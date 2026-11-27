'use strict';

/**
 * End-to-end steps for the password manager (FEATURES_SPEC F3.15). Called
 * from test/e2e.js after the profile steps; starts its own sign-in sites (two
 * ports: two origins) and launches the app on fresh data directories, once
 * per protection level.
 *
 * Everything is driven through the real UI and the real IPC. Three things are
 * done inside the main process because they cannot be done from outside:
 *   - recording every message main sends to a browser UI, to prove that no
 *     password is ever among them;
 *   - calling an IPC handler / emitting a web-page message with a sender that
 *     is not allowed to use it (the real webContents and frame objects are
 *     passed, so the sender checks run unmodified);
 *   - replacing the native open / save dialogs and reading the clipboard.
 *
 * Screenshots are taken only when NIMBUS_PW_SHOTS names a directory.
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');
const { sleep, waitFor, assert, assertEqual, tempDir, ROOT } = require('./lib');

const BULLETS = '••••••••';
const PW1 = 'cumulus-Harbour-41';
const PW2 = 'stratus/Quay+77';
const PW_B = 'second-port-Secret9';
const PW_PRIVATE = 'private-window-Pw5';
const PW_SCRIPT = 'script-set-Value3';
const PW_FRAME = 'frame-sent-Value8';
const PW_MANUAL = 'manual-entry-Pw6';
const PW_TRICKY = 'p4ss,word "quoted"\nsecond line';
const ALL_PASSWORDS = [PW1, PW2, PW_B, PW_PRIVATE, PW_SCRIPT, PW_FRAME, PW_MANUAL];

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/* ------------------------------------------------------------------------ *
 * Plain-Node checks of csv.js and vault.js (no app running)
 * ------------------------------------------------------------------------ */

async function unitChecks(scratchDirs) {
  const csv = require(path.join(ROOT, 'src', 'main', 'csv.js'));
  const vaults = require(path.join(ROOT, 'src', 'main', 'vault.js'));

  // csv: BOM, the three row ends, quotes, embedded line breaks, empty rows
  const parsed = csv.parse('﻿name,url,username,password\r\nx,https://a.example/,u,"p,""q""\nz"\n\n\rlast,,"",end');
  assertEqual(JSON.stringify(parsed), JSON.stringify([['name', 'url', 'username', 'password'], ['x', 'https://a.example/', 'u', 'p,"q"\nz'], ['last', '', '', 'end']]), 'csv.parse');
  const rows = [['name', 'url'], ['a,b', 'c"d'], ['line\nbreak', '=1+1'], ['', ' padded ']];
  assertEqual(csv.stringify(rows), 'name,url\r\n"a,b","c""d"\r\n"line\nbreak",=1+1\r\n, padded \r\n', 'csv.stringify quotes only what needs it and writes values verbatim');
  assertEqual(JSON.stringify(csv.parse(csv.stringify(rows))), JSON.stringify(rows), 'csv round trip');
  assertEqual(csv.parse('a,b\n1,2\n3,4\n5,6', { maxRows: 2 }).length, 2, 'csv.parse stops at maxRows');

  // origins
  assertEqual(vaults.originFromUrl('HTTPS://Example.COM:443/path?q#h'), 'https://example.com', 'origin: lower case, default port dropped, nothing after the host');
  assertEqual(vaults.originFromUrl('http://example.com:8080/'), 'http://example.com:8080', 'origin: other ports are kept');
  for (const bad of ['file:///etc/passwd', 'nimbus://passwords/', 'chrome-extension://abc/', 'about:blank', 'data:text/html,x', 'javascript:1', '', null, 'example.com']) {
    assertEqual(vaults.originFromUrl(bad), null, 'origin: ' + JSON.stringify(bad) + ' is not a web origin');
  }
  assertEqual(vaults.originFromSite('example.com/login'), 'https://example.com', 'site without a scheme is taken as https');
  assertEqual(vaults.originFromSite('http://192.168.1.1'), 'http://192.168.1.1', 'site with a scheme keeps it');

  // capture classification
  const saved = [{ id: 'a', username: 'ada', password: 'one' }];
  assertEqual(JSON.stringify(vaults.classifyCapture(saved, 'ada', 'one')), JSON.stringify({ kind: 'same', id: 'a' }), 'same username and password: nothing to offer');
  assertEqual(JSON.stringify(vaults.classifyCapture(saved, 'ada', 'two')), JSON.stringify({ kind: 'update', id: 'a' }), 'same username, new password: update');
  assertEqual(JSON.stringify(vaults.classifyCapture(saved, '', 'two')), JSON.stringify({ kind: 'update', id: 'a' }), 'no username and one saved login: update');
  assertEqual(JSON.stringify(vaults.classifyCapture(saved, 'Ada', 'one')), JSON.stringify({ kind: 'save' }), 'usernames are compared exactly');
  assertEqual(JSON.stringify(vaults.classifyCapture(saved.concat([{ id: 'b', username: 'bob', password: 'x' }]), '', 'two')), JSON.stringify({ kind: 'save' }), 'no username and two saved logins: save');

  // a vault with a fake crypto adapter
  const dir = tempDir('nimbus-e2e-vault-');
  scratchDirs.push(dir);
  const file = path.join(dir, 'passwords.json');
  let key = 'k1:';
  let reEncrypt = false;
  const fake = {
    protection: () => 'os',
    encrypt: async (text) => key + Buffer.from(text.split('').reverse().join(''), 'utf8').toString('hex'),
    decrypt: async (secret) => (secret.slice(0, key.length) === key || (reEncrypt && secret.slice(0, 3) === 'k1:')
      ? { ok: true, value: Buffer.from(secret.slice(3), 'hex').toString('utf8').split('').reverse().join(''), reEncrypt: reEncrypt && secret.slice(0, 3) === 'k1:' }
      : { ok: false })
  };
  let vault = vaults.createVault(dir, () => fake);
  assert(!fs.existsSync(file), 'the vault file is not created before something is saved');
  const added = await vault.add({ site: 'https://accounts.example.com/signin?x=1', username: ' Ada ', password: 'hunter2-secret' });
  assertEqual(added.ok, true, 'add');
  assertEqual(added.login.origin, 'https://accounts.example.com', 'only the origin is stored');
  assertEqual(added.login.username, ' Ada ', 'the username is stored as typed');
  assert(!('secret' in added.login) && !('password' in added.login), 'the public login carries no secret', added.login);
  assertEqual((await vault.add({ site: 'accounts.example.com', username: ' Ada ', password: 'other' })).error, 'exists', 'one login per origin and username');
  assertEqual((await vault.add({ site: 'ftp://example.com', username: 'a', password: 'b' })).error, 'invalid-site', 'non-web sites are refused');
  assertEqual((await vault.add({ site: 'example.com', username: 'a', password: '' })).error, 'invalid', 'an empty password is refused');
  assertEqual((await vault.add({ site: 'example.com', username: 'a', password: 'x'.repeat(1025) })).error, 'invalid', 'a 1025-character password is refused');
  assertEqual((await vault.add({ site: 'example.com', username: 'u'.repeat(257), password: 'b' })).error, 'invalid', 'a 257-character username is refused');
  await vault.add({ site: 'http://accounts.example.com', username: 'plain-http', password: 'http-pw' });
  await vault.add({ site: 'https://accounts.example.com:8443', username: 'other-port', password: 'port-pw' });
  await vault.add({ site: 'https://www.example.com', username: 'www', password: 'www-pw' });

  // exact-origin matching (F3.7)
  const names = async (origin) => (await vault.loginsFor(origin)).map((login) => login.username).join('|');
  assertEqual(await names('https://accounts.example.com'), ' Ada ', 'https origin gets only its own login');
  assertEqual(await names('http://accounts.example.com'), 'plain-http', 'the http version gets only the http login');
  assertEqual(await names('https://accounts.example.com:8443'), 'other-port', 'another port is another origin');
  assertEqual(await names('https://example.com'), '', 'the parent domain gets nothing');
  assertEqual(await names('https://evil.accounts.example.com'), '', 'a sub-domain gets nothing');
  assertEqual(await names('https://accounts.example.com/path'), '', 'only a bare origin is ever looked up');
  assertEqual((await vault.loginsFor('https://accounts.example.com'))[0].password, 'hunter2-secret', 'the password decrypts');

  // update: an empty password keeps the old one
  const kept = await vault.update(added.login.id, { username: 'ada', password: '' });
  assertEqual(kept.ok, true, 'update');
  assertEqual(await vault.reveal(added.login.id), 'hunter2-secret', 'an empty password on update keeps the old one');
  assertEqual((await vault.update(added.login.id, { site: 'http://accounts.example.com', username: 'plain-http' })).error, 'exists', 'update cannot create a duplicate');
  assertEqual((await vault.update('nope', { username: 'x' })).error, 'not-found', 'update of an unknown id');

  // on disk: mode 0600, no plain password
  vault.flushSync();
  const text = fs.readFileSync(file, 'utf8');
  assert(text.indexOf('hunter2-secret') === -1 && text.indexOf('http-pw') === -1, 'no plain password in the vault file');
  if (process.platform !== 'win32') assertEqual(fs.statSync(file).mode & 0o777, 0o600, 'vault file mode');
  const onDisk = JSON.parse(text);
  assertEqual(onDisk.version, 1, 'version');
  assertEqual(onDisk.protection, 'os', 'the protection level it was written under');
  assertEqual(Object.keys(onDisk.logins[0]).sort().join(','), 'createdAt,id,lastUsedAt,origin,secret,timesUsed,updatedAt,username', 'login fields on disk');

  // never list, remove / restore, clear
  assertEqual(vault.addNever('https://bank.example'), true, 'addNever');
  assertEqual(vault.addNever('https://bank.example/path'), false, 'addNever takes origins only');
  assertEqual(vault.isNever('https://bank.example'), true, 'isNever');
  const gone = await vault.remove(added.login.id);
  assertEqual((await vault.list()).logins.length, 3, 'remove');
  assertEqual(await vault.restore(gone), true, 'restore');
  assertEqual(await vault.restore(gone), false, 'restore twice');
  assertEqual((await vault.list()).logins.map((login) => login.origin.replace(/^https?:\/\//, '') + '/' + login.username).join(' '),
    'accounts.example.com/ada accounts.example.com/plain-http accounts.example.com:8443/other-port www.example.com/www', 'list order: host without www., then username');

  // export and import: a round trip into a second vault, and no overwriting
  const out = await vault.exportCsv();
  assertEqual(out.exported, 4, 'exported count');
  assertEqual(out.text.split('\r\n')[0], 'name,url,username,password', 'export header');
  assert(out.text.indexOf('accounts.example.com,https://accounts.example.com/,ada,hunter2-secret\r\n') !== -1, 'export row', out.text);
  const dir2 = tempDir('nimbus-e2e-vault-');
  scratchDirs.push(dir2);
  const second = vaults.createVault(dir2, () => fake);
  assertEqual(JSON.stringify(await second.importRows(csv.parse(out.text))), JSON.stringify({ ok: true, imported: 4, duplicates: 0, invalid: 0 }), 'import of the export');
  assertEqual(JSON.stringify(await second.importRows(csv.parse(out.text))), JSON.stringify({ ok: true, imported: 0, duplicates: 4, invalid: 0 }), 'importing again changes nothing');
  assertEqual((await second.exportCsv()).text, out.text, 'the imported vault exports the same file');
  const mixed = 'URL,Login_Username,password,note\nexample.org,eve,"a,b ""c""\nd",n\nftp://x,a,b,\nhttps://ok.example,nopass,,\nexample.org,eve,other,\n';
  assertEqual(JSON.stringify(await second.importRows(csv.parse(mixed))), JSON.stringify({ ok: true, imported: 1, duplicates: 1, invalid: 2 }), 'import: aliases, invalid rows, duplicates inside the file');
  assertEqual((await second.loginsFor('https://example.org'))[0].password, 'a,b "c"\nd', 'a quoted password with a comma, a quote and a line break imports intact');
  assertEqual((await second.importRows(csv.parse('name,url,username\nx,https://a.example,u\n'))).error, 'not-csv', 'a file without a password column is refused');

  // a secret that cannot be read here: flagged, never offered, never exported
  vault.flushSync();
  key = 'k2:';
  vault = vaults.createVault(dir, () => fake);
  const unreadable = await vault.list();
  assert(unreadable.logins.length === 4 && unreadable.logins.every((login) => login.unreadable === true), 'logins under another key are listed as unreadable', unreadable.logins);
  assertEqual(await vault.reveal(added.login.id), null, 'unreadable: no reveal');
  assertEqual(await names('https://accounts.example.com'), '', 'unreadable: not offered for filling');
  assertEqual((await vault.exportCsv()).skipped, 4, 'unreadable: skipped by the export');
  // the key rotated: readable again and stored under the new key
  vault.flushSync();
  reEncrypt = true;
  vault = vaults.createVault(dir, () => fake);
  assertEqual(await vault.reveal(added.login.id), 'hunter2-secret', 'shouldReEncrypt: still readable');
  await vault.settled();
  vault.flushSync();
  assert(readJson(file).logins.find((login) => login.id === added.login.id).secret.slice(0, 3) === 'k2:', 'shouldReEncrypt: the secret was stored again under the new key');

  // clear browsing data
  const cutoff = Date.now() + 1000;
  await vault.clear(cutoff);
  assertEqual((await vault.list()).logins.length, 4, 'clear(since) keeps older logins');
  assertEqual((await vault.list()).never.length, 1, 'clear(since) keeps the never list');
  await vault.clear(0);
  const cleared = await vault.list();
  assertEqual(cleared.logins.length + cleared.never.length, 0, 'clear(0) empties logins and the never list');

  // entries that are not what the vault writes are dropped on load
  vault.flushSync();
  fs.writeFileSync(file, '{"version":1,"logins":[{"id":"zz","origin":"https://a.example/path","username":"x","secret":"s"},{"origin":"javascript:alert(1)","username":"x","secret":"s"},{"id":"0123456789abcdef","origin":"https://ok.example","username":"x","secret":"k2:00"}]}');
  vault = vaults.createVault(dir, () => fake);
  assertEqual((await vault.list()).logins.map((login) => login.origin).join(), 'https://ok.example', 'entries that are not plain origins are dropped on load');
}

/* ------------------------------------------------------------------------ *
 * The sign-in site
 * ------------------------------------------------------------------------ */

function page(title, body) {
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>' + title + '</title>' +
    '<style>body{font:16px/1.5 system-ui,sans-serif;margin:32px;color:#222;background:#fff}label{display:block;margin:0 0 12px}' +
    'input,button{font:inherit;padding:6px 10px}input{display:block;width:260px}iframe{width:420px;height:260px;border:1px solid #999}</style></head><body>' + body +
    '<script>window.__inputs=[];window.__keys=[];' +
    'document.addEventListener("input",function(e){window.__inputs.push(e.target.name+":"+(e.isTrusted?"trusted":"scripted"))},true);' +
    'document.addEventListener("keydown",function(e){window.__keys.push(e.key)},true);</script></body></html>';
}

const FORM = (action) => '<h1>Sign in</h1><form method="post" action="' + action + '">' +
  '<label>User <input name="user" autocomplete="username"></label>' +
  '<label>Password <input type="password" name="pass" autocomplete="current-password"></label>' +
  '<button type="submit" id="go">Sign in</button></form>';

async function startLoginSite() {
  const posts = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const send = (status, body, headers) => {
      res.writeHead(status, Object.assign({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }, headers || {}));
      res.end(body);
    };
    const withBody = (done) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        const fields = new URLSearchParams(body);
        posts.push({ path: url.pathname, user: fields.get('user'), pass: fields.get('pass') });
        done();
      });
    };
    if (url.pathname === '/favicon.ico') send(204, '');
    else if (url.pathname === '/login' && req.method === 'POST') withBody(() => send(303, '', { Location: '/welcome' }));
    else if (url.pathname === '/login') send(200, page('Sign in', FORM('/login')));
    else if (url.pathname === '/login-fail' && req.method === 'POST') withBody(() => send(200, page('Sign in', '<p id="error">Wrong password.</p>' + FORM('/login-fail'))));
    else if (url.pathname === '/login-fail') send(200, page('Sign in', FORM('/login-fail')));
    else if (url.pathname === '/welcome') send(200, page('Welcome', '<h1 id="welcome">Signed in</h1><a href="/login">Sign in again</a>'));
    else if (url.pathname === '/plain') send(200, page('Plain', '<h1>Nothing to sign in to</h1>'));
    else if (url.pathname === '/frame-login') send(200, page('Framed', '<h1>Framed sign-in</h1><iframe src="/login" title="sign in"></iframe>'));
    else if (url.pathname === '/spa-login') {
      send(200, page('App', '<div id="box"><label>User <input name="user"></label><label>Password <input type="password" name="pass"></label>' +
        '<button type="button" id="go">Sign in</button></div><p id="done" hidden>Signed in</p>' +
        '<script>document.getElementById("go").addEventListener("click",function(){document.getElementById("box").style.display="none";document.getElementById("done").hidden=false})</script>'));
    } else send(404, page('Not found', '<h1>Not found</h1>'));
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    port,
    origin: 'http://127.0.0.1:' + port,
    host: '127.0.0.1:' + port,
    posts,
    close() {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(resolve));
    }
  };
}

/* ------------------------------------------------------------------------ *
 * The steps
 * ------------------------------------------------------------------------ */

async function run(options) {
  const { step, launch, makeDriver, problems, scratchDirs } = options;
  const shotsDir = process.env.NIMBUS_PW_SHOTS || '';
  const siteA = await startLoginSite();
  const siteB = await startLoginSite();
  const userDataDir = tempDir('nimbus-e2e-passwords-');
  const filesDir = tempDir('nimbus-e2e-pwfiles-');
  scratchDirs.push(userDataDir, filesDir);
  const vaultFile = (id) => path.join(userDataDir, 'profiles', id, 'passwords.json');

  let session = null;
  let app = null;
  let ui = null;
  let d = null;

  /** Quit the running app (a step that failed half-way may have left it running). */
  async function stop() {
    const running = session;
    session = null;
    if (running) await running.close();
  }

  async function start(env, dir) {
    await stop();
    session = await launch({ userDataDir: dir || userDataDir, problems, env });
    app = session.app;
    ui = session.ui;
    d = makeDriver(app, ui);
    await watchChromeMessages();
  }

  /** Record everything main sends to any browser UI from now on (idempotent per window). */
  function watchChromeMessages() {
    return app.evaluate(({ BrowserWindow }) => {
      if (!global.__pwSent) global.__pwSent = [];
      for (const win of BrowserWindow.getAllWindows()) {
        const wc = win.webContents;
        if (wc.__pwWatched || !/renderer\/index\.html/.test(wc.getURL())) continue;
        wc.__pwWatched = true;
        const send = wc.send.bind(wc);
        wc.send = (channel, ...args) => {
          global.__pwSent.push(JSON.stringify([channel, args]));
          return send(channel, ...args);
        };
      }
      return true;
    });
  }
  const sentToChrome = () => app.evaluate(() => (global.__pwSent || []).slice());
  const sentOn = async (channel) => (await sentToChrome()).map((text) => JSON.parse(text)).filter((item) => item[0] === channel).map((item) => item[1][0]);

  /** Call a registered invoke handler as if `contentsId`'s main frame had sent the message. */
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
  const clipboardText = () => app.evaluate(({ clipboard }) => clipboard.readText());

  async function shot(name, uiPage) {
    if (!shotsDir) return;
    fs.mkdirSync(shotsDir, { recursive: true });
    // rest the pointer on the empty part of the tab strip: no hover state, no tooltip
    const point = await (uiPage || ui).evaluate(() => {
      const rect = document.getElementById('tabstrip-drag').getBoundingClientRect();
      return { x: Math.round(rect.right - 12), y: Math.round(rect.top + rect.height / 2) };
    });
    await (uiPage || ui).mouse.move(point.x - 6, point.y);
    await (uiPage || ui).mouse.move(point.x, point.y);
    await sleep(500);
    const win = await app.browserWindow(uiPage || ui);
    const b = await win.evaluate((browserWindow) => browserWindow.getBounds());
    execFileSync('import', ['-display', process.env.DISPLAY, '-window', 'root', '-crop', b.width + 'x' + b.height + '+' + b.x + '+' + b.y, '+repage', path.join(shotsDir, name + '.png')]);
  }

  /** The vault file of a profile once `test` holds for it. */
  function vaultWhen(id, test, label) {
    return waitFor(() => {
      if (!fs.existsSync(vaultFile(id))) return null;
      const data = readJson(vaultFile(id));
      return test(data) ? data : null;
    }, label, { timeout: 8000 });
  }

  /** The save / update bubble and key button of a window, as the user sees them. */
  const bubbleState = (uiPage) => (uiPage || ui).evaluate(() => {
    const el = document.querySelector('.pw-bubble');
    const key = document.getElementById('btn-key');
    const rect = el ? el.getBoundingClientRect() : null;
    const keyRect = key.getBoundingClientRect();
    const input = el ? el.querySelector('input') : null;
    return {
      shown: !!el,
      keyShown: !key.hidden,
      keyLabel: key.getAttribute('aria-label'),
      title: el ? el.querySelector('h2').textContent : '',
      site: el ? el.querySelector('.pw-site').textContent : '',
      username: input ? input.value : el ? el.querySelector('.pw-value').textContent : '',
      editable: !!input,
      insecure: el ? !!el.querySelector('.pw-insecure') && el.querySelector('.pw-insecure').textContent : false,
      buttons: el ? Array.from(el.querySelectorAll('.bubble-footer button')).map((button) => button.textContent) : [],
      text: el ? el.textContent : '',
      html: el ? el.outerHTML : '',
      focusInside: el ? el.contains(document.activeElement) : false,
      box: rect ? { left: rect.left, right: rect.right, top: rect.top, width: rect.width } : null,
      keyBox: { right: keyRect.right, bottom: keyRect.bottom },
      windowWidth: window.innerWidth
    };
  });
  const waitBubble = (title, uiPage) => waitFor(async () => {
    const state = await bubbleState(uiPage);
    return state.shown && state.title === title ? state : null;
  }, 'the "' + title + '" bubble', { timeout: 8000 });
  async function noBubbleFor(ms, label, uiPage) {
    const started = Date.now();
    while (Date.now() - started < ms) {
      const state = await bubbleState(uiPage);
      assert(!state.shown && !state.keyShown, label + ': no bubble and no key button', { title: state.title, keyShown: state.keyShown });
      await sleep(250);
    }
  }
  const clickBubble = (label, uiPage) => (uiPage || ui).locator('.pw-bubble button', { hasText: label }).click();
  const toastText = (uiPage) => (uiPage || ui).evaluate(() => {
    const toast = document.querySelector('#toasts .toast');
    return toast ? toast.textContent : '';
  });

  /** Type into the sign-in form of the active tab like a person, and (by default) press the button. */
  async function signIn(guest, user, pass, opts) {
    const o = opts || {};
    await guest.locator('input[name="user"]').click();
    if (user) await guest.keyboard.type(user, { delay: 4 });
    await guest.locator('input[name="pass"]').click();
    await guest.keyboard.type(pass, { delay: 4 });
    if (o.submit !== false) await guest.locator('#go').click();
  }
  /** Navigate the window's web tab (never an internal page's tab) to `url`. */
  async function goSite(url, uiPage) {
    const host = uiPage || ui;
    const tab = (await d.tabs(host)).find((t) => /^http:/.test(t.url));
    if (tab) await host.evaluate((id) => window.NB.tabs.activate(id, { focus: 'page' }), tab.id);
    else if (!/^nimbus:\/\/newtab\//.test((await d.activeTab(host)).url)) await host.evaluate(() => window.NB.commands.run('new-tab'));
    return d.go(url, host);
  }
  const activateTab = async (url, uiPage) => {
    const host = uiPage || ui;
    const tab = (await d.tabs(host)).find((t) => t.url === url);
    assert(!!tab, 'a tab showing ' + url);
    await host.evaluate((id) => window.NB.tabs.activate(id, { focus: 'page' }), tab.id);
    return d.waitForActive(url, host);
  };
  async function signInAt(url, user, pass, uiPage) {
    const guest = await goSite(url, uiPage);
    await signIn(guest, user, pass);
    return guest;
  }
  /** Rows as the Passwords page orders them: host, then username. */
  const inPageOrder = (list) => list.slice().sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));

  /** The saved-logins list of a window. */
  const listState = (uiPage) => (uiPage || ui).evaluate(() => {
    const el = document.querySelector('.fill-list');
    if (!el) return { shown: false };
    const rect = el.getBoundingClientRect();
    const tab = window.NB.tabs.active();
    const wv = tab.webview.getBoundingClientRect();
    return {
      shown: true,
      role: el.getAttribute('role'),
      label: el.getAttribute('aria-label'),
      options: Array.from(el.querySelectorAll('[role="option"]')).map((row) => ({ name: row.querySelector('.fill-name').textContent, selected: row.getAttribute('aria-selected') })),
      insecure: !!el.querySelector('.fill-insecure'),
      manage: !!el.querySelector('.fill-manage'),
      text: el.textContent,
      box: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
      webview: { left: wv.left, top: wv.top }
    };
  });
  const waitList = (uiPage) => waitFor(async () => {
    const state = await listState(uiPage);
    return state.shown ? state : null;
  }, 'the saved-logins list', { timeout: 8000 });
  const waitNoList = (uiPage) => waitFor(async () => !(await listState(uiPage)).shown, 'the saved-logins list to close');
  async function noListFor(ms, label, uiPage) {
    const before = (await sentOn('nimbus:passwords:fillOffer')).length;
    const started = Date.now();
    while (Date.now() - started < ms) {
      assert(!(await listState(uiPage)).shown, label + ': no list');
      await sleep(200);
    }
    assertEqual((await sentOn('nimbus:passwords:fillOffer')).length, before, label + ': main sent the browser UI no fill offer');
  }
  const fieldValues = (guest) => guest.evaluate(() => ({
    user: document.querySelector('input[name="user"]').value,
    pass: document.querySelector('input[name="pass"]').value,
    inputs: window.__inputs.slice(),
    keys: window.__keys.slice(),
    url: location.href
  }));
  /** A key press delivered to the tab the way the OS delivers it (so main's before-input-event sees it). */
  const pressInGuest = async (keyCode, uiPage) => {
    const id = await guestContentsId(uiPage);
    await app.evaluate(({ webContents }, input) => {
      const wc = webContents.fromId(input.id);
      wc.sendInputEvent({ type: 'keyDown', keyCode: input.keyCode });
      if (input.keyCode === 'Enter') wc.sendInputEvent({ type: 'char', keyCode: '\r' });
      wc.sendInputEvent({ type: 'keyUp', keyCode: input.keyCode });
    }, { id, keyCode });
    await sleep(120);
  };

  /** nimbus://passwords/ in a window, with its rows rendered. */
  async function passwordsPage(uiPage) {
    await (uiPage || ui).evaluate(() => window.NB.commands.run('open-passwords'));
    const guest = await d.waitForActive('nimbus://passwords/', uiPage);
    await waitFor(() => guest.evaluate(() => !document.querySelector('.loading-state')), 'the Passwords page to load');
    return guest;
  }
  const rowsOf = (guest) => guest.evaluate(() => Array.from(document.querySelectorAll('#list > li')).map((li) => ({
    id: li.getAttribute('data-id'),
    site: li.querySelector('.pw-site').textContent,
    href: li.querySelector('.pw-site').getAttribute('href'),
    user: li.querySelector('.pw-user').textContent,
    secret: li.querySelector('.pw-secret').textContent,
    insecure: li.querySelector('.pw-site-icon').getAttribute('data-insecure') === 'true',
    eyePressed: li.querySelector('[data-action="reveal"]').getAttribute('aria-pressed'),
    eyeLabel: li.querySelector('[data-action="reveal"]').getAttribute('aria-label')
  })));
  const pageToast = (guest) => guest.evaluate(() => {
    const toast = document.querySelector('.toast');
    return toast ? toast.textContent : '';
  });
  const dialogTitle = (guest) => guest.evaluate(() => {
    const open = Array.from(document.querySelectorAll('dialog[open]')).pop();
    return open ? open.querySelector('.dialog-title').textContent : '';
  });
  const waitDialog = (guest, title) => waitFor(async () => (await dialogTitle(guest)) === title, 'the "' + title + '" dialog');
  const waitNoDialog = (guest) => waitFor(async () => (await dialogTitle(guest)) === '', 'the dialog to close');
  const topDialog = (guest) => guest.locator('dialog[open]').last();
  const stubDialog = (method, result) => app.evaluate(({ dialog }, input) => {
    global.__pwDialogs = global.__pwDialogs || [];
    dialog[input.method] = async (...args) => {
      const opts = args[args.length - 1] || {};
      global.__pwDialogs.push({ method: input.method, title: opts.title, defaultPath: opts.defaultPath || '', filters: opts.filters || [] });
      return input.result;
    };
    return true;
  }, { method, result });

  const USER = 'ada@example.com';
  const ids = {};

  /* ====================================================================== *
   * A. protection 'os' (real safeStorage calls, level forced by the test hook)
   * ====================================================================== */
  await start({ NIMBUS_TEST_PASSWORD_PROTECTION: 'os', NIMBUS_TEST_CLIPBOARD_CLEAR_MS: '1500' });

  await step('passwords: signing in offers "Save password?" after the sign-in went through; the browser UI never gets the password', async () => {
    const guest = await goSite(siteA.origin + '/login');
    assertEqual(JSON.stringify(await guest.evaluate(() => [document.querySelector('input[name="user"]').value, document.querySelector('input[name="pass"]').value])), '["",""]', 'nothing is filled on load');
    await signIn(guest, USER, PW1, { submit: false });
    await sleep(400);
    assert(!(await bubbleState()).shown, 'typing alone offers nothing');
    await guest.locator('#go').click();
    await d.waitForActive(siteA.origin + '/welcome');
    await waitBubble('Save password?');
    await sleep(300);   // let the entrance animation finish before measuring
    const state = await bubbleState();
    assertEqual(JSON.stringify(siteA.posts[siteA.posts.length - 1]), JSON.stringify({ path: '/login', user: USER, pass: PW1 }), 'the site received the sign-in');
    assertEqual(state.keyShown, true, 'the key button shows');
    assertEqual(state.keyLabel, 'Save password', 'key button label');
    assertEqual(state.site, siteA.host, 'the bubble names the site (host and port)');
    assertEqual(state.username, USER, 'the username field holds the typed username');
    assertEqual(state.editable, true, 'the username can be edited');
    assertEqual(state.insecure, 'This page isn\'t secure', 'an http page is called out');
    assertEqual(JSON.stringify(state.buttons), JSON.stringify(['Never for this site', 'Not now', 'Save']), 'buttons');
    assertEqual(state.focusInside, false, 'the bubble does not take focus');
    assert(state.text.indexOf(BULLETS) !== -1 && /Hidden/.test(state.text), 'the password shows as bullets with a hidden-text label', state.text);
    assert(state.html.indexOf(PW1) === -1, 'the bubble DOM does not contain the password');
    assert(Math.abs(state.box.right - state.keyBox.right) <= 1 && Math.abs(state.box.top - (state.keyBox.bottom + 6)) <= 1, 'the bubble hangs under the key button, right-aligned', { box: state.box, key: state.keyBox });
    assertEqual(state.box.width, 336, 'bubble width');
    // every message the browser UI got from main
    const offers = await sentOn('nimbus:passwords:offer');
    assertEqual(offers.length, 1, 'one offer was sent to the browser UI');
    assertEqual(Object.keys(offers[0]).sort().join(','), 'kind,offerId,origin,username,webContentsId', 'fields of the offer payload');
    assertEqual(JSON.stringify([offers[0].kind, offers[0].origin, offers[0].username]), JSON.stringify(['save', siteA.origin, USER]), 'offer payload');
    assert((await sentToChrome()).every((text) => text.indexOf(PW1) === -1), 'no message to the browser UI contains the password');
    assert((await ui.evaluate(() => document.documentElement.outerHTML)).indexOf(PW1) === -1, 'the browser UI document does not contain the password');
    assert(!fs.existsSync(vaultFile('default')), 'nothing is written before the user agrees');
    await shot('01-save-bubble');
    // the bubble hides with its tab and returns with it
    await ui.evaluate(() => window.NB.commands.run('new-tab'));
    await waitFor(async () => { const s = await bubbleState(); return !s.shown && !s.keyShown; }, 'bubble and key button to hide on another tab');
    await ui.evaluate(() => window.NB.commands.run('close-tab'));
    await waitBubble('Save password?');
  });

  await step('passwords: "Save" stores the login encrypted in the profile\'s vault file (mode 0600)', async () => {
    await clickBubble('Save');
    await waitFor(async () => { const s = await bubbleState(); return !s.shown && !s.keyShown; }, 'bubble and key button to go');
    assert(/^Password saved/.test(await toastText()), 'toast', await toastText());
    const data = await vaultWhen('default', (v) => v.logins.length === 1, 'the login in passwords.json');
    const login = data.logins[0];
    assertEqual(JSON.stringify([login.origin, login.username]), JSON.stringify([siteA.origin, USER]), 'origin and username on disk');
    assertEqual(data.protection, 'os', 'the protection level on disk');
    assert(typeof login.secret === 'string' && login.secret.length >= 16 && login.secret !== PW1, 'the secret is not the plain password', login.secret);
    const raw = fs.readFileSync(vaultFile('default'));
    assert(raw.indexOf(PW1) === -1, 'the plain password is not in the vault file');
    assert(raw.indexOf(Buffer.from(PW1).toString('base64')) === -1 && Buffer.from(login.secret, 'base64').indexOf(PW1) === -1, 'nor merely base64-encoded');
    assertEqual(fs.statSync(vaultFile('default')).mode & 0o777, 0o600, 'vault file mode');
    assertEqual(await app.evaluate(async ({ safeStorage }, secret) => (await safeStorage.decryptStringAsync(Buffer.from(secret, 'base64'))).result, login.secret), PW1, 'the secret is what safeStorage made of the password');
    ids.login = login.id;
    ids.secret = login.secret;
    ids.updatedAt = login.updatedAt;
  });

  await step('passwords: a failed sign-in offers nothing; a sign-in that hides its form without navigating does', async () => {
    const guest = await signInAt(siteA.origin + '/login-fail', 'grace@example.com', 'wrong-Password-1');
    await waitFor(() => guest.evaluate(() => !!document.getElementById('error')).catch(() => false), 'the form to come back with an error');
    await noBubbleFor(5000, 'failed sign-in');
    const mark = siteA.posts.length;
    const app2 = await signInAt(siteA.origin + '/spa-login', 'grace@example.com', PW2);
    const state = await waitBubble('Save password?');
    assertEqual(state.username, 'grace@example.com', 'the username from a form without a <form>');
    assertEqual(await app2.evaluate(() => location.pathname), '/spa-login', 'no navigation happened');
    assertEqual(siteA.posts.length, mark, 'nothing was posted');
    // "Not now": gone, nothing stored, and the next sign-in offers again
    await clickBubble('Not now');
    await waitFor(async () => { const s = await bubbleState(); return !s.shown && !s.keyShown; }, 'bubble to go after "Not now"');
    await sleep(600);
    assertEqual(readJson(vaultFile('default')).logins.length, 1, '"Not now" stores nothing');
  });

  await step('passwords: the same sign-in again offers nothing; a new password offers "Update password?" and keeps the login\'s id', async () => {
    await signInAt(siteA.origin + '/login', USER, PW1);
    await d.waitForActive(siteA.origin + '/welcome');
    await noBubbleFor(2500, 'same credentials');
    await signInAt(siteA.origin + '/login', USER, PW2);
    await d.waitForActive(siteA.origin + '/welcome');
    const state = await waitBubble('Update password?');
    assertEqual(state.keyLabel, 'Update password', 'key button label');
    assertEqual(state.editable, false, 'the username is plain text in an update offer');
    assertEqual(state.username, USER, 'the username');
    assertEqual(JSON.stringify(state.buttons), JSON.stringify(['Not now', 'Update']), 'no "Never for this site" on an update');
    await shot('02-update-bubble');
    await clickBubble('Update');
    const data = await vaultWhen('default', (v) => v.logins.length === 1 && v.logins[0].secret !== ids.secret, 'the new secret on disk');
    assertEqual(data.logins[0].id, ids.login, 'the id is kept');
    assert(data.logins[0].updatedAt >= ids.updatedAt && data.logins[0].updatedAt > 0, 'updatedAt moved', data.logins[0].updatedAt);
    assertEqual(await app.evaluate(async ({ safeStorage }, secret) => (await safeStorage.decryptStringAsync(Buffer.from(secret, 'base64'))).result, data.logins[0].secret), PW2, 'the stored password is the new one');
    assert(/^Password updated/.test(await toastText()), 'toast', await toastText());
    assert((await sentToChrome()).every((text) => text.indexOf(PW2) === -1 && text.indexOf(PW1) === -1), 'still no password in anything sent to the browser UI');
  });

  await step('passwords: "Never for this site" is remembered, listed under "Never saved", and can be taken back', async () => {
    await signInAt(siteB.origin + '/login', 'bob', PW_B);
    await d.waitForActive(siteB.origin + '/welcome');
    await waitBubble('Save password?');
    await clickBubble('Never for this site');
    await waitFor(async () => !(await bubbleState()).shown, 'bubble to go');
    assertEqual(await toastText(), 'Nimbus won\'t offer to save passwords for ' + siteB.host, 'toast');
    const data = await vaultWhen('default', (v) => v.never.length === 1, 'the never list on disk');
    assertEqual(JSON.stringify(data.never), JSON.stringify([siteB.origin]), 'never list');
    assertEqual(data.logins.length, 1, 'nothing was saved for that site');
    await signInAt(siteB.origin + '/login', 'bob', PW_B);
    await d.waitForActive(siteB.origin + '/welcome');
    await noBubbleFor(2500, 'a site on the never list');
    const guest = await passwordsPage();
    const never = () => guest.evaluate(() => Array.from(document.querySelectorAll('#never > li')).map((li) => li.textContent));
    assertEqual(JSON.stringify(await never()), JSON.stringify([siteB.host]), 'the site is listed under "Never saved"');
    await guest.locator('#never button[aria-label="Remove ' + siteB.host + ' from this list"]').click();
    await waitFor(async () => JSON.stringify(await never()) === JSON.stringify(['No sites yet.']), 'the never list to empty');
    assertEqual(await pageToast(guest), 'Nimbus will offer to save passwords for ' + siteB.host + ' again', 'toast');
    await ui.evaluate(() => window.NB.commands.run('close-tab'));
    await signInAt(siteB.origin + '/login', 'bob', PW_B);
    await d.waitForActive(siteB.origin + '/welcome');
    await waitBubble('Save password?');
    await clickBubble('Not now');
    await waitFor(async () => !(await bubbleState()).shown, 'bubble to go');
  });

  await step('passwords: a value a script put in the field is never offered; the page cannot reach the bridge', async () => {
    const guest = await goSite(siteA.origin + '/login');
    // the page's own world: no Nimbus API of any kind
    const world = await guest.evaluate(() => ({
      nimbusPage: typeof window.nimbusPage,
      nimbus: typeof window.nimbus,
      require: typeof window.require,
      ipc: typeof window.ipcRenderer,
      process: typeof window.process,
      electron: typeof window.electron,
      leaked: Object.getOwnPropertyNames(window).filter((name) => /nimbus|vault|ipcrenderer|electron|contextbridge/i.test(name))
    }));
    assertEqual(JSON.stringify(world), JSON.stringify({ nimbusPage: 'undefined', nimbus: 'undefined', require: 'undefined', ipc: 'undefined', process: 'undefined', electron: 'undefined', leaked: [] }), 'nothing is exposed to a web page');
    // script-set values, then form.submit()
    await guest.evaluate((pw) => {
      document.querySelector('input[name="user"]').value = 'mallory';
      document.querySelector('input[name="pass"]').value = pw;
      document.querySelector('form').submit();
    }, PW_SCRIPT);
    await d.waitForActive(siteA.origin + '/welcome');
    assertEqual(siteA.posts[siteA.posts.length - 1].pass, PW_SCRIPT, 'the scripted sign-in itself went through');
    await noBubbleFor(2500, 'script-set password + form.submit()');
    // script-set values, a synthetic input event and a synthetic click
    const again = await goSite(siteA.origin + '/spa-login');
    await again.evaluate((pw) => {
      const field = document.querySelector('input[name="pass"]');
      field.value = pw;
      field.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('go').click();
    }, PW_SCRIPT);
    await waitFor(() => again.evaluate(() => !document.getElementById('done').hidden), 'the scripted click to run');
    await noBubbleFor(5000, 'script-set password + synthetic click');
    assertEqual((await sentOn('nimbus:passwords:offer')).filter((offer) => offer.username === 'mallory').length, 0, 'no offer was ever sent for it');
  });

  await step('passwords: main takes messages only from the top frame of a web page, with the origin it sees itself', async () => {
    const guest = await goSite(siteA.origin + '/frame-login');
    await waitFor(() => guest.frames().length === 2 && guest.frames()[1].url() === siteA.origin + '/login', 'the iframe to load');
    const wcId = await guestContentsId();
    const emit = (frameKind, payload) => app.evaluate(({ ipcMain, webContents }, input) => {
      const wc = webContents.fromId(input.wcId);
      const frame = input.frameKind === 'child' ? wc.mainFrame.frames[0] : wc.mainFrame;
      if (!frame) return 'no frame';
      ipcMain.emit('nimbus:passwords:capture', { sender: wc, senderFrame: frame }, input.payload);
      ipcMain.emit('nimbus:passwords:captureConfirmed', { sender: wc, senderFrame: frame });
      return 'sent';
    }, { wcId, frameKind, payload });
    // from the sub-frame: dropped
    assertEqual(await emit('child', { username: 'framed', password: PW_FRAME, signup: false }), 'sent', 'the message was delivered to main');
    await noBubbleFor(1500, 'capture sent by a sub-frame');
    // malformed payloads from the top frame: dropped, and nothing throws
    for (const bad of [null, 'x', [], { username: 'a' }, { username: 5, password: 'x' }, { username: 'a', password: '' }, { username: 'a', password: 'x'.repeat(1025) }, { username: 'u'.repeat(257), password: 'x' }]) {
      assertEqual(await emit('top', bad), 'sent', 'delivered');
    }
    await noBubbleFor(1200, 'malformed capture payloads');
    // from an internal page and from the browser UI: not a web page, dropped
    const chromeId = await chromeContentsId();
    assertEqual(await app.evaluate(({ ipcMain, webContents }, input) => {
      const wc = webContents.fromId(input.chromeId);
      ipcMain.emit('nimbus:passwords:capture', { sender: wc, senderFrame: wc.mainFrame }, { username: 'chrome', password: input.pw, signup: false });
      ipcMain.emit('nimbus:passwords:captureConfirmed', { sender: wc, senderFrame: wc.mainFrame });
      return 'sent';
    }, { chromeId, pw: PW_FRAME }), 'sent', 'delivered');
    await noBubbleFor(1200, 'capture sent by the browser UI');
    // control: the very same message from the top frame of the page is accepted — for the origin main sees, not one it is told
    assertEqual(await emit('top', { username: 'framed', password: PW_FRAME, signup: false, origin: 'https://bank.example' }), 'sent', 'delivered');
    const state = await waitBubble('Save password?');
    assertEqual(state.site, siteA.host, 'the offer is for the sender frame\'s own origin; an origin in the payload is ignored');
    await clickBubble('Not now');
    await waitFor(async () => !(await bubbleState()).shown, 'bubble to go');
    // the vault channels reject every caller but nimbus://passwords/
    const historyGuest = await (async () => { await ui.evaluate(() => window.NB.commands.run('open-history')); return d.waitForActive('nimbus://history/'); })();
    assertEqual(await historyGuest.evaluate(() => typeof window.nimbusPage.passwords + '/' + typeof window.nimbusPage.passwordStatus), 'undefined/undefined', 'nimbusPage.passwords does not exist on nimbus://history/');
    const historyId = await guestContentsId();
    for (const [channel, args] of [['passwords:reveal', [ids.login]], ['passwords:list', []], ['passwords:copy', [ids.login]], ['passwords:exportCsv', []], ['passwords:optIn', []], ['passwords:status', []]]) {
      for (const [who, senderId] of [['nimbus://history/', historyId], ['the browser UI', chromeId], ['a web page', wcId]]) {
        const outcome = await invokeAs(senderId, 'nimbus:' + channel, args);
        assert(outcome.rejected && /may not use/.test(outcome.rejected), channel + ' from ' + who + ' is rejected', outcome);
      }
    }
    for (const channel of ['passwords:resolveOffer', 'passwords:fill', 'passwords:setPickerArmed']) {
      const outcome = await invokeAs(historyId, 'nimbus:' + channel, ['x', 1, 'y']);
      assert(outcome.rejected && /may not use/.test(outcome.rejected), channel + ' from an internal page is rejected', outcome);
    }
    await ui.evaluate(() => window.NB.commands.run('close-tab'));
    const settingsGuest = await (async () => { await ui.evaluate(() => window.NB.commands.run('open-settings')); return d.waitForActive('nimbus://settings/'); })();
    assertEqual(await settingsGuest.evaluate(() => typeof window.nimbusPage.passwords + '/' + typeof window.nimbusPage.passwordStatus), 'undefined/function', 'on nimbus://settings/ only the status is available');
    await ui.evaluate(() => window.NB.commands.run('close-tab'));
  });

  await step('passwords: no offer in a private window, and nothing is written', async () => {
    const before = fs.readFileSync(vaultFile('default'), 'utf8');
    await ui.evaluate(() => window.NB.commands.run('new-tab'));   // leave the web tab as it is
    await ui.evaluate(() => { window.nimbus.win.newPrivateWindow(); });
    const priv = await waitFor(async () => {
      for (const candidate of d.uiPages()) {
        if (await candidate.evaluate(() => !!(window.NB && window.NB.isPrivate && window.NB.tabs && window.NB.tabs.active())).catch(() => false)) return candidate;
      }
      return null;
    }, 'the private window', { timeout: 20000 });
    assertEqual(await priv.evaluate(() => window.nimbus.bootstrap.isPrivate), true, 'the new window is private');
    await watchChromeMessages();
    const offersBefore = (await sentOn('nimbus:passwords:offer')).length;
    await signInAt(siteA.origin + '/login', 'private@example.com', PW_PRIVATE, priv);
    await d.waitForActive(siteA.origin + '/welcome', priv);
    assertEqual(siteA.posts[siteA.posts.length - 1].pass, PW_PRIVATE, 'the private sign-in went through');
    await noBubbleFor(3000, 'private window', priv);
    assertEqual((await sentOn('nimbus:passwords:offer')).length, offersBefore, 'main sent no offer');
    assertEqual(fs.readFileSync(vaultFile('default'), 'utf8'), before, 'the vault file is unchanged');
    const guest = await passwordsPage(priv);
    assertEqual(await guest.evaluate(() => { const b = document.getElementById('private-banner'); return b.hidden ? '' : b.textContent; }), 'You\'re in a private window. Nimbus won\'t offer to save passwords here.', 'the Passwords page says so in a private window');
    await priv.evaluate(() => { window.nimbus.win.close(); }).catch(() => {});
    await waitFor(() => d.uiPages().length === 1, 'the private window to close');
    await ui.evaluate(() => window.NB.commands.run('close-tab'));
  });

  await step('passwords: focusing a sign-in field lists the saved login under it; choosing it fills both fields and submits nothing', async () => {
    const usedBefore = readJson(vaultFile('default')).logins[0];
    const guest = await goSite(siteA.origin + '/login');
    await sleep(500);
    assertEqual(JSON.stringify(await guest.evaluate(() => [document.querySelector('input[name="user"]').value, document.querySelector('input[name="pass"]').value])), '["",""]', 'nothing is filled on page load');
    assert(!(await listState()).shown, 'no list before a field is focused');
    await guest.locator('input[name="user"]').click();
    const state = await waitList();
    const field = await guest.evaluate(() => { const r = document.querySelector('input[name="user"]').getBoundingClientRect(); return { left: r.left, bottom: r.bottom, width: r.width }; });
    assert(Math.abs(state.box.top - (state.webview.top + field.bottom)) <= 6, 'the list is within 6 px below the field', { list: state.box, webview: state.webview, field });
    assert(Math.abs(state.box.left - (state.webview.left + field.left)) <= 1, 'and starts at the field\'s left edge', { list: state.box, webview: state.webview, field });
    assert(state.box.width >= 240 && state.box.width <= 344, 'list width is clamped to 240–344', state.box.width);
    assertEqual(state.role, 'listbox', 'role');
    assertEqual(state.label, 'Saved logins for ' + siteA.host, 'label');
    assertEqual(JSON.stringify(state.options), JSON.stringify([{ name: USER, selected: 'false' }]), 'one option with the username, not highlighted');
    assertEqual(state.insecure, true, 'an http page is called out in the list');
    assertEqual(state.manage, true, 'the "Manage passwords" row');
    const chromeHtml = await ui.evaluate(() => document.documentElement.outerHTML);
    assert(ALL_PASSWORDS.every((pw) => chromeHtml.indexOf(pw) === -1), 'no password anywhere in the browser UI document');
    const offers = await sentOn('nimbus:passwords:fillOffer');
    const offer = offers[offers.length - 1];
    assertEqual(Object.keys(offer).sort().join(','), 'kind,logins,origin,rect,secure,token,webContentsId', 'fields of the fill offer');
    assertEqual(JSON.stringify(offer.logins), JSON.stringify([{ id: ids.login, username: USER }]), 'the fill offer carries ids and usernames only');
    assertEqual(await guest.evaluate(() => document.activeElement.name), 'user', 'focus stays in the page');
    await shot('03-account-picker');
    // choose with the pointer (a list that only just appeared ignores presses for half a second)
    await sleep(600);
    await ui.locator('.fill-list [role="option"]').click();
    await waitFor(async () => (await fieldValues(guest)).pass !== '', 'the fields to be filled');
    const filled = await fieldValues(guest);
    assertEqual(JSON.stringify([filled.user, filled.pass]), JSON.stringify([USER, PW2]), 'both fields hold the saved values');
    assert(filled.inputs.indexOf('user:scripted') !== -1 && filled.inputs.indexOf('pass:scripted') !== -1, 'an input event fired on each field', filled.inputs);
    assertEqual(filled.url, siteA.origin + '/login', 'nothing was submitted');
    await waitNoList();
    await sleep(400);
    assert(!(await listState()).shown, 'filling does not bring the list back');
    assertEqual(await guest.evaluate(() => document.activeElement.name), 'pass', 'focus is on the password field');
    assert((await sentToChrome()).every((text) => ALL_PASSWORDS.every((pw) => text.indexOf(pw) === -1)), 'the fill went to the page, never through the browser UI');
    // the filled sign-in works, and is not offered again
    const mark = siteA.posts.length;
    await guest.locator('#go').click();
    await d.waitForActive(siteA.origin + '/welcome');
    assertEqual(JSON.stringify(siteA.posts.slice(mark)), JSON.stringify([{ path: '/login', user: USER, pass: PW2 }]), 'the site received the filled credentials: the login succeeds');
    await noBubbleFor(2000, 'signing in with the filled login');
    const data = await vaultWhen('default', (v) => v.logins[0].timesUsed > usedBefore.timesUsed && v.logins[0].lastUsedAt > usedBefore.lastUsedAt, 'the use to be recorded');
    assertEqual(data.logins.length, 1, 'still one login');
    assertEqual(data.logins[0].secret, usedBefore.secret, 'using a login does not touch its secret');
  });

  await step('passwords: the list works from the keyboard — arrows and Enter are relayed by main, Escape closes it, Enter without a highlight reaches the page', async () => {
    const guest = await goSite(siteA.origin + '/login');
    // focus moved by a script, without the user touching anything: no list
    await sleep(1200);
    await guest.evaluate(() => document.querySelector('input[name="user"]').focus());
    assertEqual(await guest.evaluate(() => document.activeElement.name), 'user', 'the script focused the field');
    await noListFor(1200, 'a field focused by a script');
    // a click on the field that already has focus asks for the list
    await guest.locator('input[name="user"]').click();
    await waitList();
    // a choice made the instant the list appears is ignored (the press was aimed at the page):
    // the row is clicked from inside the browser UI the moment the list is added
    await ui.evaluate(() => {
      window.__instantClicks = 0;
      const observer = new MutationObserver(() => {
        const row = document.querySelector('.fill-list [role="option"]');
        if (!row || row.__clicked) return;
        row.__clicked = true;
        window.__instantClicks += 1;
        row.click();
        observer.disconnect();
      });
      observer.observe(document.getElementById('layer'), { childList: true, subtree: true });
    });
    await guest.locator('input[name="pass"]').click();
    await waitFor(() => ui.evaluate(() => window.__instantClicks === 1), 'the instant click on the new list');
    await sleep(400);
    assertEqual(JSON.stringify(await fieldValues(guest).then((v) => [v.user, v.pass])), '["",""]', 'a press on a list that just appeared fills nothing');
    await waitList();
    await sleep(600);
    await pressInGuest('Down');
    await waitFor(async () => (await listState()).options[0].selected === 'true', 'ArrowDown to highlight the row');
    await pressInGuest('Up');
    assertEqual((await listState()).options[0].selected, 'true', 'ArrowUp wraps around on a one-row list');
    assertEqual(JSON.stringify((await fieldValues(guest)).keys), '[]', 'the page never saw the arrow keys');
    await pressInGuest('Enter');
    await waitFor(async () => (await fieldValues(guest)).pass === PW2, 'Enter to fill');
    const filled = await fieldValues(guest);
    assertEqual(JSON.stringify([filled.user, filled.pass, filled.url]), JSON.stringify([USER, PW2, siteA.origin + '/login']), 'both fields filled, nothing submitted');
    assertEqual(JSON.stringify(filled.keys), '[]', 'the page did not see that Enter either');
    await waitNoList();
    // Escape closes the list and still reaches the page
    await guest.locator('input[name="user"]').click();
    await waitList();
    await pressInGuest('Escape');
    await waitNoList();
    assertEqual(JSON.stringify((await fieldValues(guest)).keys), '["Escape"]', 'Escape is not swallowed');
    await pressInGuest('Down');
    assert(!(await listState()).shown, 'a closed list stays closed');
    assert((await fieldValues(guest)).keys.indexOf('ArrowDown') !== -1, 'and the arrow keys belong to the page again', (await fieldValues(guest)).keys);
    // typing closes the list
    await guest.locator('input[name="pass"]').click();
    await waitList();
    await guest.keyboard.type('x');
    await waitNoList();
    await guest.keyboard.press('Backspace');
    // Enter with the list open but nothing highlighted is the page's: the form submits
    await guest.locator('input[name="user"]').click();
    await waitList();
    const mark = siteA.posts.length;
    await pressInGuest('Enter');
    await d.waitForActive(siteA.origin + '/welcome');
    assertEqual(siteA.posts.length, mark + 1, 'Enter without a highlighted row reached the page');
    await waitNoList();
  });

  await step('passwords: nothing is offered on another port, another spelling of the host, the https/http twin, an iframe, or with "Offer to fill" off', async () => {
    // another port
    let guest = await goSite(siteB.origin + '/login');
    await guest.locator('input[name="user"]').click();
    await noListFor(1200, 'second port');
    // the same server under another host name
    const local = 'http://localhost:' + siteA.port;
    guest = await goSite(local + '/login');
    assertEqual(await guest.evaluate(() => document.querySelector('h1').textContent), 'Sign in', 'the same site answers as localhost');
    await guest.locator('input[name="pass"]').click();
    await noListFor(1200, 'localhost spelling');
    // an iframe of the very origin the login was saved for
    guest = await goSite(siteA.origin + '/frame-login');
    await guest.frameLocator('iframe').locator('input[name="user"]').click();
    await noListFor(1200, 'iframe');
    await guest.keyboard.type('framed-user');
    await guest.frameLocator('iframe').locator('input[name="pass"]').click();
    await guest.keyboard.type(PW_FRAME);
    await guest.frameLocator('iframe').locator('#go').click();
    await waitFor(() => guest.frames().length === 2 && guest.frames()[1].url() === siteA.origin + '/welcome', 'the framed sign-in to go through');
    await noBubbleFor(2500, 'a sign-in inside an iframe');
    // the https twin of an http origin (and the other way round)
    const page2 = await passwordsPage();
    const addedHttps = await page2.evaluate((input) => window.nimbusPage.passwords.add(input), { site: 'https://127.0.0.1:' + siteB.port, username: 'https-only', password: PW_MANUAL });
    assertEqual(addedHttps.ok, true, 'a login for the https origin of the second site');
    assertEqual(addedHttps.login.origin, 'https://127.0.0.1:' + siteB.port, 'its origin');
    await ui.evaluate(() => window.NB.commands.run('close-tab'));
    guest = await goSite(siteB.origin + '/login');
    await guest.locator('input[name="user"]').click();
    await noListFor(1200, 'an https login on the http page');
    // the switch
    await ui.evaluate(() => window.nimbus.settings.set({ offerToFillPasswords: false }));
    guest = await goSite(siteA.origin + '/login');
    await guest.locator('input[name="user"]').click();
    await noListFor(1200, '"Offer to fill" off');
    await ui.evaluate(() => window.nimbus.settings.set({ offerToFillPasswords: true }));
    guest = await goSite(siteA.origin + '/login');
    await guest.locator('input[name="user"]').click();
    await waitList();
  });

  await step('passwords: fill is refused for a tab that has moved to another origin, for a wrong token and for another window\'s tab', async () => {
    const offers = await sentOn('nimbus:passwords:fillOffer');
    const offer = offers[offers.length - 1];
    assertEqual(offer.origin, siteA.origin, 'the list on screen is for the first site');
    assertEqual(JSON.stringify(await ui.evaluate((o) => window.nimbus.passwords.fill(o.webContentsId, o.token + 1, o.logins[0].id), offer)), JSON.stringify({ ok: false, error: 'stale' }), 'a token that was never issued');
    assertEqual(JSON.stringify(await ui.evaluate((o) => window.nimbus.passwords.fill(o.webContentsId, o.token, 'ffffffffffffffff'), offer)), JSON.stringify({ ok: false, error: 'not-found' }), 'an unknown login');
    // the tab navigates to the other origin
    const guest = await goSite(siteB.origin + '/login');
    assertEqual(JSON.stringify(await ui.evaluate((o) => window.nimbus.passwords.fill(o.webContentsId, o.token, o.logins[0].id), offer)), JSON.stringify({ ok: false, error: 'stale' }), 'the tab now shows another origin');
    await sleep(300);
    assertEqual(JSON.stringify(await fieldValues(guest).then((v) => [v.user, v.pass, v.inputs])), JSON.stringify(['', '', []]), 'the page on the other origin received nothing');
    assertEqual(JSON.stringify(await ui.evaluate(() => window.nimbus.passwords.fill(999999, 1, 'x'))), JSON.stringify({ ok: false, error: 'stale' }), 'a tab that does not exist');
    assertEqual(JSON.stringify(await ui.evaluate(() => window.nimbus.passwords.resolveOffer('0000000000000000', 'save', { username: 'x' }))), JSON.stringify({ ok: false, error: 'not-found' }), 'an offer that does not exist');
    // the browser UI cannot switch on unencrypted storage through the settings channel
    await ui.evaluate(() => window.nimbus.settings.set({ allowWeakPasswordStorage: true }));
    assertEqual((await ui.evaluate(() => window.nimbus.settings.get())).allowWeakPasswordStorage, false, 'allowWeakPasswordStorage cannot be set to true through settings.set');
  });

  let pwPage = null;
  await step('passwords page: lists logins; reveal hides again on a tab switch; copy goes through main and the clipboard is cleared', async () => {
    pwPage = await passwordsPage();
    assertEqual(await pwPage.title(), 'Passwords', 'document title');
    let rows = await rowsOf(pwPage);
    assertEqual(JSON.stringify(rows.map((row) => [row.site, row.user, row.secret, row.insecure])), JSON.stringify(inPageOrder([[siteA.host, USER, BULLETS, true], ['127.0.0.1:' + siteB.port, 'https-only', BULLETS, false]])), 'rows: host, username, bullets');
    assertEqual(rows.find((row) => row.user === USER).href, siteA.origin + '/', 'the site links to its origin');
    ids.httpsOnly = rows.find((row) => row.user === 'https-only').id;
    const secretOf = async (id) => (await rowsOf(pwPage)).find((row) => row.id === id);
    assertEqual(await pwPage.evaluate(() => document.getElementById('count').textContent), '2 passwords', 'count line');
    assertEqual(await pwPage.evaluate(() => document.getElementById('protection').hidden), true, 'no protection note under OS protection');
    assertEqual(JSON.stringify(await pwPage.evaluate(() => Array.from(document.querySelectorAll('.sidebar .nav-item')).map((a) => a.textContent.trim() + (a.getAttribute('aria-current') ? '*' : '')))),
      JSON.stringify(['Bookmarks', 'History', 'Downloads', 'Passwords*', 'Extensions', 'Profiles', 'Settings']), 'sidebar');
    assert((await pwPage.content()).indexOf(PW2) === -1, 'the page does not hold a password before one is revealed');
    const status = await pwPage.evaluate(() => window.nimbusPage.passwords.status());
    assertEqual(JSON.stringify([status.protection, status.canStore, status.optedIn, status.count, status.isPrivate]), JSON.stringify(['os', true, false, 2, false]), 'status');
    const listed = await pwPage.evaluate(() => window.nimbusPage.passwords.list());
    assert(listed.logins.every((login) => !('secret' in login) && !('password' in login)), 'list() carries no secrets', listed.logins);
    await shot('04-passwords-page-light');
    await ui.evaluate(() => window.nimbus.settings.set({ theme: 'dark' }));
    await waitFor(() => pwPage.evaluate(() => document.documentElement.getAttribute('data-theme') === 'dark'), 'dark theme');
    await shot('05-passwords-page-dark');
    await ui.evaluate(() => window.nimbus.settings.set({ theme: 'light' }));
    await waitFor(() => pwPage.evaluate(() => document.documentElement.getAttribute('data-theme') === 'light'), 'light theme');

    // reveal
    const first = pwPage.locator('#list > li[data-id="' + ids.login + '"]');
    assertEqual((await secretOf(ids.login)).eyeLabel, 'Show password for ' + siteA.host, 'eye button label');
    await first.locator('[data-action="reveal"]').click();
    await waitFor(async () => (await secretOf(ids.login)).secret === PW2, 'the password to show');
    assertEqual(JSON.stringify([(await secretOf(ids.login)).eyePressed, (await secretOf(ids.login)).eyeLabel]), JSON.stringify(['true', 'Hide password']), 'the eye button is pressed');
    // only one at a time
    await pwPage.locator('#list > li[data-id="' + ids.httpsOnly + '"] [data-action="reveal"]').click();
    await waitFor(async () => (await secretOf(ids.httpsOnly)).secret === PW_MANUAL, 'the second password to show');
    assertEqual((await secretOf(ids.login)).secret, BULLETS, 'revealing another row hides the first');
    // hidden again after switching tabs
    await ui.evaluate(() => window.NB.commands.run('new-tab'));
    await d.waitForActive('nimbus://newtab/');
    await ui.evaluate(() => window.NB.commands.run('close-tab'));
    await d.waitForActive('nimbus://passwords/');
    rows = await rowsOf(pwPage);
    assertEqual(JSON.stringify(rows.map((row) => [row.secret, row.eyePressed])), JSON.stringify([[BULLETS, 'false'], [BULLETS, 'false']]), 'passwords are hidden again after the tab was in the background');
    assert((await pwPage.content()).indexOf(PW_MANUAL) === -1, 'and gone from the page');

    // copy: main writes the clipboard, and clears it (the delay is shortened by the test hook)
    await app.evaluate(({ clipboard }) => clipboard.writeText('before'));
    await first.locator('[data-action="copy"]').click();
    await waitFor(async () => (await clipboardText()) === PW2, 'the password on the clipboard');
    assertEqual(await pageToast(pwPage), 'Password copied. It will be cleared from the clipboard in 30 seconds.', 'toast');
    await waitFor(async () => (await clipboardText()) === '', 'the clipboard to be cleared', { timeout: 6000 });
    // something else copied meanwhile is left alone
    await first.locator('[data-action="copy"]').click();
    await waitFor(async () => (await clipboardText()) === PW2, 'the password on the clipboard again');
    await app.evaluate(({ clipboard }) => clipboard.writeText('something else'));
    await sleep(2200);
    assertEqual(await clipboardText(), 'something else', 'the clipboard is not cleared when it holds something else');
  });

  await step('passwords page: add (with the conflict message), edit keeping the password, delete with Undo, search and the count line', async () => {
    // add through the dialog
    await pwPage.locator('#add').click();
    await waitDialog(pwPage, 'Add password');
    let dialog = topDialog(pwPage);
    await dialog.locator('button[type="submit"]').click();
    assertEqual(await dialog.locator('.field-error:not([hidden])').first().textContent(), 'Enter a site address, like example.com.', 'an empty site is refused');
    await dialog.locator('input[name="site"]').fill('forecast.example.org/login?next=1');
    await dialog.locator('input[name="username"]').fill('carol');
    await dialog.locator('button[type="submit"]').click();
    assertEqual(await dialog.locator('.field-error:not([hidden])').first().textContent(), 'Enter a password.', 'an empty password is refused');
    await dialog.locator('input[name="password"]').fill(PW_MANUAL);
    assertEqual(await dialog.locator('input[name="password"]').getAttribute('type'), 'password', 'the password field hides what is typed');
    await dialog.locator('button[type="submit"]').click();
    await waitNoDialog(pwPage);
    await waitFor(async () => (await rowsOf(pwPage)).length === 3, 'the new row');
    assertEqual(await pageToast(pwPage), 'Password saved', 'toast');
    let rows = await rowsOf(pwPage);
    assertEqual(JSON.stringify(rows.map((row) => row.site + '/' + row.user)), JSON.stringify(inPageOrder([[siteA.host, USER], ['127.0.0.1:' + siteB.port, 'https-only'], ['forecast.example.org', 'carol']]).map((row) => row.join('/'))), 'sorted by host, then username');
    const carol = rows.find((row) => row.user === 'carol').id;
    assertEqual(await pwPage.evaluate((id) => window.nimbusPage.passwords.reveal(id), carol), PW_MANUAL, 'the added password');
    assertEqual((await vaultWhen('default', (v) => v.logins.length === 3, 'three logins on disk')).logins.find((login) => login.id === carol).origin, 'https://forecast.example.org', 'only the origin of the typed address is stored');
    assert(fs.readFileSync(vaultFile('default')).indexOf(PW_MANUAL) === -1, 'the added password is not in the file as plain text');

    // the same site and username again: inline conflict
    await pwPage.locator('#add').click();
    await waitDialog(pwPage, 'Add password');
    dialog = topDialog(pwPage);
    await dialog.locator('input[name="site"]').fill('https://forecast.example.org');
    await dialog.locator('input[name="username"]').fill('carol');
    await dialog.locator('input[name="password"]').fill('another-Password-2');
    await dialog.locator('button[type="submit"]').click();
    await waitFor(async () => (await dialog.locator('.field-error:not([hidden])').count()) === 1, 'the conflict message');
    assertEqual(await dialog.locator('.field-error:not([hidden])').textContent(), 'You already saved a password for this site and username.', 'conflict message');
    assertEqual(await dialogTitle(pwPage), 'Add password', 'the dialog stays open');
    await dialog.locator('button', { hasText: 'Cancel' }).click();
    await waitNoDialog(pwPage);
    assertEqual((await rowsOf(pwPage)).length, 3, 'nothing was added');

    // edit: new username, password left empty
    await pwPage.locator('li[data-id="' + carol + '"] [data-action="more"]').click();
    assertEqual(JSON.stringify(await pwPage.evaluate(() => Array.from(document.querySelectorAll('.menu .menu-item')).map((item) => item.textContent))), JSON.stringify(['Copy username', 'Edit…', 'Delete']), 'row menu');
    await pwPage.locator('.menu .menu-item', { hasText: 'Edit…' }).click();
    await waitDialog(pwPage, 'Edit password');
    dialog = topDialog(pwPage);
    assertEqual(JSON.stringify([await dialog.locator('input[name="site"]').inputValue(), await dialog.locator('input[name="username"]').inputValue(), await dialog.locator('input[name="password"]').inputValue(), await dialog.locator('input[name="password"]').getAttribute('placeholder')]),
      JSON.stringify(['https://forecast.example.org', 'carol', '', 'Unchanged']), 'edit prefills site and username, not the password');
    await dialog.locator('input[name="username"]').fill('carol.jones');
    await dialog.locator('button[type="submit"]').click();
    await waitNoDialog(pwPage);
    await waitFor(async () => (await rowsOf(pwPage)).some((row) => row.user === 'carol.jones'), 'the edited username');
    assertEqual(await pageToast(pwPage), 'Password updated', 'toast');
    assertEqual(await pwPage.evaluate((id) => window.nimbusPage.passwords.reveal(id), carol), PW_MANUAL, 'leaving the password empty keeps the old one');

    // search and the count line
    await pwPage.locator('#search').fill('FORECAST jones');
    await waitFor(async () => (await rowsOf(pwPage)).length === 1, 'the search to filter');
    assertEqual(await pwPage.evaluate(() => document.getElementById('count').textContent), '1 result for “FORECAST jones”', 'count line while searching');
    await pwPage.locator('#search').fill('127.0.0.1');
    await waitFor(async () => (await rowsOf(pwPage)).length === 2, 'two results');
    assertEqual(await pwPage.evaluate(() => document.getElementById('count').textContent), '2 results for “127.0.0.1”', 'count line, plural');
    await pwPage.locator('#search').fill('no-such-site');
    await waitFor(() => pwPage.evaluate(() => /No passwords match “no-such-site”/.test(document.getElementById('state').textContent)), 'the no-results state');
    await pwPage.locator('#search').fill('');
    await waitFor(async () => (await rowsOf(pwPage)).length === 3, 'all rows again');

    // delete, then Undo
    await pwPage.locator('li[data-id="' + carol + '"] [data-action="more"]').click();
    await pwPage.locator('.menu .menu-item', { hasText: 'Delete' }).click();
    await waitFor(async () => (await rowsOf(pwPage)).length === 2, 'the row to go');
    assert(/^Password deleted/.test(await pageToast(pwPage)), 'toast', await pageToast(pwPage));
    assertEqual(await pwPage.evaluate(() => document.getElementById('count').textContent), '2 passwords', 'count after deleting');
    await vaultWhen('default', (v) => v.logins.length === 2, 'two logins on disk');
    await pwPage.locator('.toast .toast-action', { hasText: 'Undo' }).click();
    await waitFor(async () => (await rowsOf(pwPage)).length === 3, 'the row to come back');
    assertEqual(await pwPage.evaluate((id) => window.nimbusPage.passwords.reveal(id), carol), PW_MANUAL, 'the restored login still has its password');
    ids.carol = carol;
  });

  await step('passwords page: the generator honours length and character options and gives a new value every time', async () => {
    await pwPage.locator('#generate').click();
    await waitDialog(pwPage, 'Generate password');
    const dialog = topDialog(pwPage);
    const value = () => dialog.locator('#gen-output').inputValue();
    const first = await value();
    assertEqual(first.length, 20, 'default length');
    assert(/[0-9]/.test(first) && /[!@#$%^&*()\-_=+[\]{};:,.?]/.test(first) && /[a-z]/.test(first) && /[A-Z]/.test(first), 'letters, a digit and a symbol by default', first);
    assertEqual(await dialog.locator('.gen-length-value').textContent(), '20 characters', 'length label');
    await dialog.locator('button[aria-label="Generate another"]').click();
    const second = await value();
    assert(second !== first && second.length === 20, '"Generate another" gives a different value', [first, second]);
    await dialog.locator('input[type="range"]').fill('64');
    await waitFor(async () => (await value()).length === 64, 'a 64-character password');
    assertEqual(await dialog.locator('input[type="range"]').getAttribute('aria-valuetext'), '64 characters', 'aria-valuetext');
    await dialog.locator('input[name="avoid"]').check();
    for (let i = 0; i < 6; i += 1) {
      const sample = await value();
      assert(sample.length === 64 && !/[0Oo1lI]/.test(sample), 'no look-alike characters when "avoid" is ticked', sample);
      assert(/[2-9]/.test(sample) && /[!@#$%^&*()\-_=+[\]{};:,.?]/.test(sample), 'still a digit and a symbol', sample);
      await dialog.locator('button[aria-label="Generate another"]').click();
    }
    await dialog.locator('input[name="digits"]').uncheck();
    await dialog.locator('input[name="symbols"]').uncheck();
    await dialog.locator('input[type="range"]').fill('8');
    await waitFor(async () => (await value()).length === 8, 'an 8-character password');
    for (let i = 0; i < 6; i += 1) {
      const sample = await value();
      assert(/^[a-zA-Z]{8}$/.test(sample) && /[a-z]/.test(sample) && /[A-Z]/.test(sample), 'letters only, both cases', sample);
      await dialog.locator('button[aria-label="Generate another"]').click();
    }
    const copied = await value();
    await dialog.locator('button[type="submit"]').click();   // "Copy password"
    await waitFor(async () => (await clipboardText()) === copied, 'the generated password on the clipboard');
    await waitNoDialog(pwPage);
    await waitFor(async () => (await clipboardText()) === '', 'the clipboard to be cleared again', { timeout: 6000 });

    // from the Add dialog: "Use password" fills and reveals the field
    await pwPage.locator('#add').click();
    await waitDialog(pwPage, 'Add password');
    const add = topDialog(pwPage);
    await add.locator('input[name="site"]').fill('generated.example.net');
    await add.locator('input[name="username"]').fill('dora');
    await add.locator('button', { hasText: 'Generate a strong password' }).click();
    await waitDialog(pwPage, 'Generate password');
    const used = await topDialog(pwPage).locator('#gen-output').inputValue();
    await shot('06-add-dialog-generator');
    assertEqual(await topDialog(pwPage).locator('button[type="submit"]').textContent(), 'Use password', 'the generator offers "Use password" here');
    await topDialog(pwPage).locator('button[type="submit"]').click();
    await waitDialog(pwPage, 'Add password');
    await waitFor(async () => (await add.locator('input[name="password"]').inputValue()) !== '', 'the generated password to arrive in the field');
    assertEqual(JSON.stringify([await add.locator('input[name="password"]').inputValue(), await add.locator('input[name="password"]').getAttribute('type')]), JSON.stringify([used, 'text']), 'the generated password is in the field, shown');
    await add.locator('button[type="submit"]').click();
    await waitNoDialog(pwPage);
    await waitFor(async () => (await rowsOf(pwPage)).length === 4, 'the generated login in the list');
    const dora = (await rowsOf(pwPage)).find((row) => row.user === 'dora');
    assertEqual(await pwPage.evaluate((id) => window.nimbusPage.passwords.reveal(id), dora.id), used, 'the generated password was saved');
    assertEqual((await pwPage.evaluate((id) => window.nimbusPage.passwords.remove(id), dora.id)).ok, true, 'tidy up');
    await waitFor(async () => (await rowsOf(pwPage)).length === 3, 'three rows again');
  });

  const exportFile = path.join(filesDir, 'export.csv');
  await step('passwords page: export warns first, writes the common CSV format (mode 0600), and a second profile has its own empty vault', async () => {
    await stubDialog('showSaveDialog', { canceled: false, filePath: exportFile });
    await pwPage.locator('#more').click();
    assertEqual(JSON.stringify(await pwPage.evaluate(() => Array.from(document.querySelectorAll('.menu .menu-item')).map((item) => item.textContent + (item.getAttribute('aria-disabled') === 'true' ? ' (off)' : '')))), JSON.stringify(['Import from a file…', 'Export to a file…']), 'page menu');
    await pwPage.locator('.menu .menu-item', { hasText: 'Export to a file…' }).click();
    await waitDialog(pwPage, 'Export passwords?');
    const dialog = topDialog(pwPage);
    assertEqual(JSON.stringify(await dialog.locator('.dialog-message').allTextContents()), JSON.stringify(['The file will contain all 3 passwords from this profile as readable text. Anyone who can open the file can read them.', 'Keep it somewhere safe and delete it when you\'re done.']), 'the warning');
    assertEqual(await dialog.evaluate((node) => document.activeElement.textContent + '|' + node.querySelector('button[type="submit"]').className), 'Cancel|btn btn-danger', 'focus starts on Cancel; the confirm button is the destructive kind');
    await shot('07-export-warning');
    assert(!fs.existsSync(exportFile), 'nothing is written before confirming');
    await dialog.locator('button[type="submit"]').click();
    await waitFor(() => fs.existsSync(exportFile), 'the export file');
    await waitFor(async () => /^Passwords exported/.test(await pageToast(pwPage)), 'the toast');
    const text = fs.readFileSync(exportFile, 'utf8');
    assertEqual(text, 'name,url,username,password\r\n' + inPageOrder([
      [siteA.host, USER, siteA.host + ',' + siteA.origin + '/,' + USER + ',' + PW2 + '\r\n'],
      ['127.0.0.1:' + siteB.port, 'https-only', '127.0.0.1:' + siteB.port + ',https://127.0.0.1:' + siteB.port + '/,https-only,' + PW_MANUAL + '\r\n'],
      ['forecast.example.org', 'carol.jones', 'forecast.example.org,https://forecast.example.org/,carol.jones,' + PW_MANUAL + '\r\n']
    ]).map((row) => row[2]).join(''), 'the export file');
    assertEqual(fs.statSync(exportFile).mode & 0o777, 0o600, 'export file mode');
    const asked = await app.evaluate(() => global.__pwDialogs.slice(-1)[0]);
    assertEqual(path.basename(asked.defaultPath), 'Nimbus passwords.csv', 'default file name');
    assertEqual(JSON.stringify(fs.readdirSync(filesDir)), JSON.stringify(['export.csv']), 'no temp file is left next to it');

    // a second profile: its own vault
    const profilesGuest = await (async () => { await ui.evaluate(() => window.NB.commands.run('open-profiles')); return d.waitForActive('nimbus://profiles/'); })();
    const created = await profilesGuest.evaluate(() => window.nimbusPage.profiles.create({ name: 'Work', accent: 'sky', glyph: 'briefcase' }));
    assertEqual(created.ok, true, 'the second profile');
    ids.work = created.profile.id;
    const work = await d.windowOf('Work');
    await watchChromeMessages();
    const workPage = await passwordsPage(work);
    assertEqual((await rowsOf(workPage)).length, 0, 'the new profile lists no logins');
    assert(/No saved passwords/.test(await workPage.evaluate(() => document.getElementById('state').textContent)), 'its Passwords page shows the empty state');
    assert(!fs.existsSync(vaultFile(ids.work)), 'and has no vault file yet');
    assertEqual((await invokeAs(await guestContentsId(work), 'nimbus:passwords:reveal', [ids.login])).value, null, 'a login id of the first profile means nothing in the second');
    // not offered or filled there either
    const guest = await goSite(siteA.origin + '/login', work);
    await guest.locator('input[name="user"]').click();
    await noListFor(1200, 'the other profile', work);
    const offer = (await sentOn('nimbus:passwords:fillOffer')).slice(-1)[0];
    assertEqual(JSON.stringify(await work.evaluate((input) => window.nimbus.passwords.fill(input.wcId, 1, input.loginId), { wcId: await guestContentsId(work), loginId: offer.logins[0].id })), JSON.stringify({ ok: false, error: 'stale' }), 'nor can the other profile\'s browser UI fill it');
    assertEqual(JSON.stringify(await fieldValues(guest).then((v) => [v.user, v.pass])), '["",""]', 'the fields stay empty');
  });

  await step('passwords page: importing the export into the other profile gives the same logins; again changes nothing; odd files are handled', async () => {
    const work = await d.windowOf('Work');
    const workPage = await passwordsPage(work);
    const importVia = async (file) => {
      await stubDialog('showOpenDialog', { canceled: false, filePaths: [file] });
      await workPage.locator('#more').click();
      await workPage.locator('.menu .menu-item', { hasText: 'Import from a file…' }).click();
    };
    const resultLines = async () => {
      await waitDialog(workPage, 'Import finished');
      const lines = await topDialog(workPage).locator('.pw-result p').allTextContents();
      assertEqual(await topDialog(workPage).locator('button:visible').allTextContents().then((list) => list.join('|')), 'Done', 'one button');
      await topDialog(workPage).locator('button[type="submit"]').click();
      await waitNoDialog(workPage);
      return lines;
    };
    await importVia(exportFile);
    assertEqual(JSON.stringify(await resultLines()), JSON.stringify(['3 passwords imported.']), 'result of the import');
    const asked = await app.evaluate(() => global.__pwDialogs.slice(-1)[0]);
    assertEqual(JSON.stringify(asked.filters), JSON.stringify([{ name: 'CSV files', extensions: ['csv'] }]), 'file dialog filter');
    await waitFor(async () => (await rowsOf(workPage)).length === 3, 'three rows in the second profile');
    assertEqual(JSON.stringify((await rowsOf(workPage)).map((row) => row.site + '/' + row.user)), JSON.stringify((await rowsOf(pwPage)).map((row) => row.site + '/' + row.user)), 'the same logins as in the first profile');
    for (const row of await rowsOf(workPage)) {
      const expected = row.user === USER ? PW2 : PW_MANUAL;
      assertEqual(await workPage.evaluate((id) => window.nimbusPage.passwords.reveal(id), row.id), expected, 'imported password of ' + row.user);
    }
    const imported = await vaultWhen(ids.work, (v) => v.logins.length === 3, 'the second profile\'s vault file');
    assertEqual(fs.statSync(vaultFile(ids.work)).mode & 0o777, 0o600, 'its mode');
    assert(fs.readFileSync(vaultFile(ids.work)).indexOf(PW2) === -1, 'imported passwords are encrypted too');
    // again: all already saved, nothing changes
    await importVia(exportFile);
    assertEqual(JSON.stringify(await resultLines()), JSON.stringify(['3 skipped because they were already saved.']), 'result of importing again');
    await sleep(600);
    assertEqual(JSON.stringify(readJson(vaultFile(ids.work)).logins), JSON.stringify(imported.logins), 'the vault is unchanged');
    // a quoted password with a comma, a quote and a line break; a row without a password; a BOM
    const tricky = path.join(filesDir, 'tricky.csv');
    fs.writeFileSync(tricky, '﻿name,url,username,password,note\r\nTricky,tricky.example.com/account,eve,"' + PW_TRICKY.replace(/"/g, '""') + '",hello\r\nBroken,https://broken.example,frank,,\r\n');
    await importVia(tricky);
    assertEqual(JSON.stringify(await resultLines()), JSON.stringify(['1 password imported.', '1 skipped because the row had no valid address or no password.']), 'result for the tricky file');
    await waitFor(async () => (await rowsOf(workPage)).length === 4, 'the tricky row');
    const eve = (await rowsOf(workPage)).find((row) => row.user === 'eve');
    assertEqual(eve.site, 'tricky.example.com', 'its site');
    assertEqual(await workPage.evaluate((id) => window.nimbusPage.passwords.reveal(id), eve.id), PW_TRICKY, 'the tricky password arrived intact');
    // not a password export
    const wrong = path.join(filesDir, 'wrong.csv');
    fs.writeFileSync(wrong, 'name,url,username\r\nx,https://x.example,u\r\n');
    await importVia(wrong);
    await waitFor(async () => (await pageToast(workPage)) === 'That file doesn\'t look like a password export. It needs the columns url, username and password.', 'the "not a password export" toast');
    assertEqual((await rowsOf(workPage)).length, 4, 'nothing was imported from it');
    // cancelling the file dialog does nothing
    await stubDialog('showOpenDialog', { canceled: true, filePaths: [] });
    assertEqual(JSON.stringify(await workPage.evaluate(() => window.nimbusPage.passwords.importCsv())), JSON.stringify({ ok: false, error: 'cancelled' }), 'cancelled import');
    // the first profile did not notice any of this
    assertEqual((await rowsOf(pwPage)).length, 3, 'the first profile still has its three logins');
    assertEqual(readJson(vaultFile('default')).logins.length, 3, 'on disk too');
  });

  await step('passwords: cloning a profile copies its vault only when "Saved passwords" is ticked', async () => {
    const profilesGuest = await (async () => { await ui.evaluate(() => window.NB.commands.run('open-profiles')); return d.waitForActive('nimbus://profiles/'); })();
    const cloneWork = async (name, passwords) => {
      const started = await profilesGuest.evaluate((input) => window.nimbusPage.profiles.clone(input.id, {
        name: input.name, accent: 'moss', closeWindows: true,
        copy: { settings: true, bookmarks: true, history: false, siteData: false, passwords: input.passwords, extensions: false }
      }), { id: ids.work, name, passwords });
      assertEqual(started.ok, true, 'the clone "' + name + '" starts');
      const list = await waitFor(async () => {
        const now = await profilesGuest.evaluate(() => window.nimbusPage.profiles.list());
        return !now.job && now.profiles.some((profile) => profile.name === name) ? now : null;
      }, 'the clone "' + name + '" to finish', { timeout: 30000 });
      return list.profiles.find((profile) => profile.name === name).id;
    };
    const sourceText = fs.readFileSync(vaultFile(ids.work), 'utf8');
    ids.withPasswords = await cloneWork('With passwords', true);
    ids.withoutPasswords = await cloneWork('Without passwords', false);
    assertEqual(fs.readFileSync(vaultFile(ids.withPasswords), 'utf8'), sourceText, 'ticked: the vault file is copied');
    assertEqual(fs.statSync(vaultFile(ids.withPasswords)).mode & 0o777, 0o600, 'and keeps mode 0600');
    assert(!fs.existsSync(vaultFile(ids.withoutPasswords)), 'unticked: the clone has no vault file');
    assertEqual(fs.readFileSync(vaultFile(ids.work), 'utf8'), sourceText, 'the source is unchanged');
    // the copy really is usable in the clone, and offered there
    assertEqual((await profilesGuest.evaluate((id) => window.nimbusPage.profiles.open(id), ids.withPasswords)).ok, true, 'open the clone');
    const cloneUi = await d.windowOf('With passwords');
    await watchChromeMessages();
    const clonePage = await passwordsPage(cloneUi);
    await waitFor(async () => (await rowsOf(clonePage)).length === 4, 'four logins in the clone');
    const eve = (await rowsOf(clonePage)).find((row) => row.user === 'eve');
    assertEqual(await clonePage.evaluate((id) => window.nimbusPage.passwords.reveal(id), eve.id), PW_TRICKY, 'a cloned password can be read');
    const guest = await goSite(siteA.origin + '/login', cloneUi);
    await guest.locator('input[name="user"]').click();
    assertEqual(JSON.stringify((await waitList(cloneUi)).options.map((option) => option.name)), JSON.stringify([USER]), 'the clone is offered the copied login');
    await cloneUi.evaluate(() => { window.nimbus.win.close(); }).catch(() => {});
    await waitFor(() => d.uiPages().length === 1, 'the clone\'s window to close');
    // the clone without passwords
    assertEqual((await profilesGuest.evaluate((id) => window.nimbusPage.profiles.open(id), ids.withoutPasswords)).ok, true, 'open the other clone');
    const bareUi = await d.windowOf('Without passwords');
    const barePage = await passwordsPage(bareUi);
    assertEqual((await rowsOf(barePage)).length, 0, 'the clone made without passwords lists none');
    await bareUi.evaluate(() => { window.nimbus.win.close(); }).catch(() => {});
    await waitFor(() => d.uiPages().length === 1, 'its window to close');
    await ui.evaluate(() => window.NB.commands.run('close-tab'));
  });

  await step('passwords: "Clear browsing data" with "Saved passwords" removes logins in the time range; "All time" also empties the never list', async () => {
    // put one site on the never list again, through the real flow
    await signInAt(siteB.origin + '/login', 'bob', PW_B);
    await d.waitForActive(siteB.origin + '/welcome');
    await waitBubble('Save password?');
    await clickBubble('Never for this site');
    await vaultWhen('default', (v) => v.never.length === 1 && v.logins.length === 3, 'three logins and one never-entry before clearing');
    const settingsGuest = await (async () => { await ui.evaluate(() => window.NB.commands.run('open-settings')); return d.waitForActive('nimbus://settings/'); })();
    const clear = async (range) => {
      await settingsGuest.locator('#clear-data').click();
      await waitFor(() => settingsGuest.evaluate(() => !!document.querySelector('dialog[open]')), 'the clear-data dialog');
      const dialog = settingsGuest.locator('dialog[open]');
      assertEqual(await dialog.locator('label.check', { hasText: 'Saved passwords' }).locator('.check-hint').textContent(), 'Removes passwords saved in this profile in the chosen time range.', 'the hint of the new checkbox');
      for (const name of ['history', 'cookies', 'cache', 'downloads']) await dialog.locator('input[name="' + name + '"]').uncheck();
      await dialog.locator('input[name="passwords"]').check();
      await dialog.locator('select[name="range"]').selectOption(range);
      await dialog.locator('button[type="submit"]').click();
      await waitFor(() => settingsGuest.evaluate(() => !document.querySelector('dialog[open]')), 'the dialog to close');
    };
    // a range that starts after every login was created clears nothing
    const future = await settingsGuest.evaluate(() => window.nimbusPage.data.clear({ passwords: true, since: Date.now() + 3600000 }));
    assertEqual(future.ok, true, 'data.clear');
    await sleep(600);
    assertEqual(readJson(vaultFile('default')).logins.length, 3, 'logins created before the range start are kept');
    assertEqual(readJson(vaultFile('default')).never.length, 1, 'and so is the never list');
    await clear('3600000');
    const afterHour = await vaultWhen('default', (v) => v.logins.length === 0, 'the logins of the last hour to be removed');
    assertEqual(afterHour.never.length, 1, '"Last hour" leaves the never list alone');
    await clear('0');
    const afterAll = await vaultWhen('default', (v) => v.never.length === 0, 'the never list to be emptied by "All time"');
    assertEqual(afterAll.logins.length, 0, 'no logins');
    await activateTab('nimbus://passwords/');
    await waitFor(() => pwPage.evaluate(() => /No saved passwords/.test(document.getElementById('state').textContent) && document.querySelectorAll('#list > li').length === 0), 'the Passwords page to show its empty state');
    assertEqual(readJson(vaultFile(ids.work)).logins.length, 4, 'the other profile\'s vault is untouched');
  });

  await step('passwords: nothing password-related was ever sent to a browser UI or written to a log', async () => {
    const sent = await sentToChrome();
    assert(sent.some((text) => text.indexOf('nimbus:passwords:offer') !== -1) && sent.some((text) => text.indexOf('nimbus:passwords:fillOffer') !== -1), 'the record of messages is not empty', sent.length);
    for (const pw of ALL_PASSWORDS.concat([PW_TRICKY])) {
      assert(sent.every((text) => text.indexOf(pw) === -1 && text.indexOf(JSON.stringify(pw).slice(1, -1)) === -1), 'no message to a browser UI contains a password');
    }
    await session.drainMainErrors();
    assert(problems.every((problem) => ALL_PASSWORDS.every((pw) => problem.text.indexOf(pw) === -1)), 'no problem line contains a password');
  });

  // quitting with a copied password on the clipboard clears it
  await step('passwords: quitting clears a password that is still on the clipboard', async () => {
    const added = await pwPage.evaluate((pw) => window.nimbusPage.passwords.add({ site: 'quit.example.com', username: 'q', password: pw }), PW_MANUAL);
    assertEqual(added.ok, true, 'a login to copy');
    // the timed clearing is pushed far away, so only the quit path can clear it
    await app.evaluate(() => { process.env.NIMBUS_TEST_CLIPBOARD_CLEAR_MS = '600000'; });
    assertEqual(await pwPage.evaluate((id) => window.nimbusPage.passwords.copy(id), added.login.id), true, 'copy');
    await sleep(300);
    assertEqual(await clipboardText(), PW_MANUAL, 'the password is on the clipboard');
    // Read the clipboard while the app quits, after its own 'before-quit' work (listeners run in order).
    await app.evaluate(({ app: electronApp, clipboard }) => {
      let asked = false;
      electronApp.on('before-quit', (event) => {
        // the first 'before-quit' is the one Nimbus holds back to clear the clipboard; look on the one that goes through
        if (event.defaultPrevented || asked) return;
        asked = true;
        event.preventDefault();
        clipboard.readText().then((text) => {
          const load = process.mainModule.require.bind(process.mainModule);
          load('fs').writeFileSync(load('path').join(electronApp.getPath('userData'), 'clipboard-at-quit.txt'), JSON.stringify(text));
          electronApp.quit();
        });
      });
    });
    await stop();
    assertEqual(fs.readFileSync(path.join(userDataDir, 'clipboard-at-quit.txt'), 'utf8'), '""', 'the clipboard was empty when the app quit');
    assert(fs.readFileSync(vaultFile('default')).indexOf(PW_MANUAL) === -1, 'and the vault written on quit holds no plain password');
  });

  /* ====================================================================== *
   * B. protection 'weak' (what this machine really has: basic_text)
   * ====================================================================== */
  const weakDir = tempDir('nimbus-e2e-passwords-weak-');
  scratchDirs.push(weakDir);
  const weakVault = path.join(weakDir, 'profiles', 'default', 'passwords.json');
  await start({ NIMBUS_TEST_PASSWORD_PROTECTION: 'weak' }, weakDir);

  await step('passwords, weak storage: saving is off until the explicit opt-in; the page and Settings say why', async () => {
    await signInAt(siteA.origin + '/login', USER, PW1);
    await d.waitForActive(siteA.origin + '/welcome');
    await noBubbleFor(3000, 'weak storage, not opted in');
    assert(!fs.existsSync(weakVault), 'nothing is written');
    const guest = await passwordsPage();
    const note = () => guest.evaluate(() => {
      const el = document.getElementById('protection');
      return el.hidden ? null : { role: el.getAttribute('role'), title: el.querySelector('.pw-protection-title').textContent, body: el.querySelector('.pw-protection-body').textContent, button: el.querySelector('button').textContent, icon: !!el.querySelector('.icon svg') };
    });
    assertEqual(JSON.stringify(await note()), JSON.stringify({
      role: 'note',
      title: 'Nimbus can\'t protect saved passwords on this computer',
      body: 'No system keyring was found, so passwords could only be stored in a form that other programs on this computer could read. Saving is turned off.',
      button: 'Save passwords anyway…',
      icon: true
    }), 'the protection note');
    const status = await guest.evaluate(() => window.nimbusPage.passwords.status());
    assertEqual(JSON.stringify([status.protection, status.backend, status.canStore, status.optedIn]), JSON.stringify(['weak', 'basic_text', false, false]), 'status');
    assert(/Saving is turned off on this computer\. See the note above\./.test(await guest.evaluate(() => document.getElementById('state').textContent)), 'the empty state points at the note');
    assertEqual(JSON.stringify(await guest.evaluate(() => window.nimbusPage.passwords.add({ site: 'example.com', username: 'a', password: 'refused-Password' }))), JSON.stringify({ ok: false, error: 'storage-off' }), 'main refuses to store while it is off');
    await shot('08-weak-protection-notice');

    // Settings: the switch is off and disabled whatever is stored
    await ui.evaluate(() => window.NB.commands.run('open-settings'));
    const settingsGuest = await d.waitForActive('nimbus://settings/');
    const row = () => settingsGuest.evaluate(() => {
      const button = document.getElementById('offer-save');
      return { checked: button.getAttribute('aria-checked'), disabled: button.disabled, desc: document.getElementById('offer-save-desc').textContent, fill: document.getElementById('offer-fill').getAttribute('aria-checked') };
    });
    await waitFor(async () => (await row()).disabled, 'the switch to be disabled');
    assertEqual(JSON.stringify(await row()), JSON.stringify({ checked: 'false', disabled: true, desc: 'Turned off because passwords can\'t be stored securely on this computer.', fill: 'true' }), '"Offer to save passwords" in Settings');
    assertEqual((await d.settings()).offerToSavePasswords, true, 'although the stored setting is on');
    assertEqual(JSON.stringify(await settingsGuest.evaluate(() => Array.from(document.querySelectorAll('#subnav .subnav-item')).map((a) => a.textContent))), JSON.stringify(['Appearance', 'Search', 'On startup', 'Downloads', 'Passwords', 'Privacy', 'About']), 'Settings sections');
    await settingsGuest.locator('#manage-passwords').click();
    await d.waitForActive('nimbus://passwords/');
    await ui.evaluate(() => window.NB.commands.run('back'));
    await d.waitForActive('nimbus://settings/');
    await activateTab('nimbus://passwords/');

    // "Add password" asks first; Cancel changes nothing
    await guest.locator('#add').click();
    await waitDialog(guest, 'Save passwords without encryption?');
    let dialog = topDialog(guest);
    assertEqual(JSON.stringify(await dialog.locator('.dialog-message').allTextContents()), JSON.stringify([
      'This computer has no system keyring, so Nimbus can only scramble saved passwords with a key that is the same on every computer. Any program running under your account, and anyone who can read your files, could recover them.',
      'You can turn this off again at any time.'
    ]), 'the opt-in text');
    assertEqual(await dialog.evaluate((node) => document.activeElement.textContent + '|' + node.querySelector('button[type="submit"]').textContent), 'Cancel|Save anyway', 'focus on Cancel; "Save anyway"');
    await dialog.locator('button', { hasText: 'Cancel' }).click();
    await waitNoDialog(guest);
    await sleep(300);
    assertEqual(await dialogTitle(guest), '', 'no Add dialog after Cancel');
    assertEqual((await d.settings()).allowWeakPasswordStorage, false, 'still not opted in');

    // "Save anyway" → the Add dialog follows, the note changes, saving works
    await guest.locator('#add').click();
    await waitDialog(guest, 'Save passwords without encryption?');
    await topDialog(guest).locator('button[type="submit"]').click();
    await waitDialog(guest, 'Add password');
    assertEqual((await d.settings()).allowWeakPasswordStorage, true, 'opted in');
    dialog = topDialog(guest);
    await dialog.locator('input[name="site"]').fill('weak.example.com');
    await dialog.locator('input[name="username"]').fill('wendy');
    await dialog.locator('input[name="password"]').fill(PW_MANUAL);
    await dialog.locator('button[type="submit"]').click();
    await waitNoDialog(guest);
    await waitFor(async () => (await rowsOf(guest)).length === 1, 'the added login');
    assertEqual(JSON.stringify(await note()), JSON.stringify({
      role: 'note',
      title: 'Saved passwords aren\'t encrypted on this computer',
      body: 'Other programs running under your account can read them. Use a system keyring to protect them.',
      button: 'Stop saving',
      icon: true
    }), 'the note after opting in');
    const data = await waitFor(() => (fs.existsSync(weakVault) && readJson(weakVault).logins.length === 1 ? readJson(weakVault) : null), 'the weak vault file');
    assertEqual(data.protection, 'weak', 'the file records the level it was written under');
    assertEqual(fs.statSync(weakVault).mode & 0o777, 0o600, 'mode 0600 here too');
    assert(fs.readFileSync(weakVault).indexOf(PW_MANUAL) === -1, 'scrambled, not plain');

    // now the sign-in offers to save
    await signInAt(siteA.origin + '/login', USER, PW1);
    await d.waitForActive(siteA.origin + '/welcome');
    await waitBubble('Save password?');
    await clickBubble('Save');
    await waitFor(() => readJson(weakVault).logins.length === 2, 'the saved sign-in');
    // and Settings follows
    await activateTab('nimbus://settings/');
    await waitFor(async () => !(await row()).disabled, 'the switch to be enabled after the opt-in');
    assertEqual(JSON.stringify([(await row()).checked, (await row()).desc]), JSON.stringify(['true', 'Nimbus asks before saving. Never in private windows.']), 'the switch shows the stored value again');
    // "Offer to save" off: no offer
    await settingsGuest.locator('#offer-save').click();
    await waitFor(async () => (await d.settings()).offerToSavePasswords === false, 'the setting');
    await signInAt(siteB.origin + '/login', 'bob', PW_B);
    await d.waitForActive(siteB.origin + '/welcome');
    await noBubbleFor(2500, '"Offer to save passwords" off');
    await ui.evaluate(() => window.nimbus.settings.set({ offerToSavePasswords: true }));

    // "Stop saving": entries stay, new ones are refused
    await activateTab('nimbus://passwords/');
    await guest.locator('#stop-saving').click();
    await waitFor(async () => (await note()).button === 'Save passwords anyway…', 'the note to go back');
    assertEqual(await pageToast(guest), 'Nimbus won\'t save new passwords', 'toast');
    assertEqual((await rowsOf(guest)).length, 2, 'existing entries are kept');
    assertEqual(await guest.evaluate((id) => window.nimbusPage.passwords.reveal(id), (await rowsOf(guest)).find((r) => r.user === 'wendy').id), PW_MANUAL, 'and can still be revealed');
  });

  /* ====================================================================== *
   * C. protection 'none' (no encryption at all)
   * ====================================================================== */
  const noneDir = tempDir('nimbus-e2e-passwords-none-');
  scratchDirs.push(noneDir);
  const noneVault = path.join(noneDir, 'profiles', 'default', 'passwords.json');
  await start({ NIMBUS_TEST_PASSWORD_PROTECTION: 'none' }, noneDir);

  await step('passwords, no encryption: the note says "plain text", and after the opt-in the file says so too', async () => {
    const guest = await passwordsPage();
    assertEqual(await guest.evaluate(() => document.querySelector('#protection .pw-protection-body').textContent), 'Encryption isn\'t available on this system, so passwords could only be stored as plain text. Saving is turned off.', 'the note');
    const status = await guest.evaluate(() => window.nimbusPage.passwords.status());
    assertEqual(JSON.stringify([status.protection, status.backend, status.canStore]), JSON.stringify(['none', 'unavailable', false]), 'status');
    await guest.locator('#opt-in').click();
    await waitDialog(guest, 'Save passwords without encryption?');
    assertEqual((await topDialog(guest).locator('.dialog-message').allTextContents())[0], 'Encryption isn\'t available, so saved passwords would be stored as readable text. Any program running under your account, and anyone who can read your files, could read them.', 'the opt-in text for no encryption');
    await topDialog(guest).locator('button[type="submit"]').click();
    await waitNoDialog(guest);
    const added = await guest.evaluate((pw) => window.nimbusPage.passwords.add({ site: 'plain.example.com', username: 'pat', password: pw }), PW_MANUAL);
    assertEqual(added.ok, true, 'add after the opt-in');
    const data = await waitFor(() => (fs.existsSync(noneVault) && readJson(noneVault).logins.length === 1 ? readJson(noneVault) : null), 'the vault file');
    assertEqual(data.protection, 'none', 'the level on disk');
    assertEqual(data.logins[0].secret, 'plain:' + Buffer.from(PW_MANUAL).toString('base64'), 'the secret is marked plain');
    assertEqual(fs.statSync(noneVault).mode & 0o777, 0o600, 'still mode 0600');
    assertEqual(await guest.evaluate((id) => window.nimbusPage.passwords.reveal(id), added.login.id), PW_MANUAL, 'and reads back');
  });

  await stop();
  await siteA.close();
  await siteB.close();
}

module.exports = { unitChecks, run };
