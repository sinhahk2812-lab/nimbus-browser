'use strict';

/**
 * Shared helpers for the end-to-end test (test/e2e.js) and the screenshot
 * script (test/screenshots.js): a local web server with the pages the tests
 * browse, an Electron launcher that collects every error the app produces,
 * and small utilities for driving the browser UI and its <webview> tabs.
 */

const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const http = require('http');

const ROOT = path.resolve(__dirname, '..');
const HOLD_READY = path.join(__dirname, 'hold-ready.js');

function requirePlaywright() {
  try {
    return require('playwright');
  } catch (err) {
    const extra = [process.env.PLAYWRIGHT_MODULE, '/opt/node-tools/node_modules/playwright'].filter(Boolean);
    for (const candidate of extra) {
      try {
        return require(candidate);
      } catch (inner) {
        // try the next location
      }
    }
    throw err;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Poll `fn` until it returns something truthy; throws with `label` on timeout. */
async function waitFor(fn, label, options) {
  const timeout = (options && options.timeout) || 10000;
  const interval = (options && options.interval) || 80;
  const started = Date.now();
  let lastError = null;
  let last;
  for (;;) {
    try {
      last = await fn();
      if (last) return last;
      lastError = null;
    } catch (err) {
      lastError = err;
    }
    if (Date.now() - started > timeout) {
      const detail = lastError ? ' (last error: ' + String(lastError.message || lastError).split('\n')[0] + ')' : ' (last value: ' + JSON.stringify(last) + ')';
      throw new Error('timed out waiting for ' + label + detail);
    }
    await sleep(interval);
  }
}

function assert(condition, message, detail) {
  if (condition) return;
  throw new Error(message + (detail === undefined ? '' : ' — got ' + JSON.stringify(detail)));
}

function assertEqual(actual, expected, message) {
  if (actual === expected) return;
  throw new Error(message + ' — expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual));
}

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** A TCP port nothing is listening on (connections to it are refused). */
async function closedPort() {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

/* ------------------------------------------------------------------ server */

/** A flat-colour 32 x 32 PNG (favicons for the test site). */
function solidPng(r, g, b) {
  const zlib = require('zlib');
  const size = 32;
  const row = Buffer.alloc(1 + size * 3);
  for (let x = 0; x < size; x += 1) {
    row[1 + x * 3] = r;
    row[2 + x * 3] = g;
    row[3 + x * 3] = b;
  }
  const raw = Buffer.concat(Array.from({ length: size }, () => row));
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const out = Buffer.alloc(8 + data.length + 4);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(zlib.crc32(body) >>> 0, 8 + data.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;   // bit depth
  header[9] = 2;   // RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

const FAVICON = solidPng(0x0e, 0x7c, 0x86);
const SITE_COLOURS = [[0x2f, 0x6f, 0xd0], [0xc2, 0x4a, 0x2a], [0x4c, 0x7a, 0x34], [0x7a, 0x4f, 0xc4], [0xb5, 0x7a, 0x12], [0x1f, 0x86, 0x7a], [0xb0, 0x3a, 0x6a]];

function siteColour(name) {
  let sum = 0;
  for (let i = 0; i < name.length; i += 1) sum = (sum * 31 + name.charCodeAt(i)) >>> 0;
  return SITE_COLOURS[sum % SITE_COLOURS.length];
}

const FIND_WORD = 'zephyrquill';
const FIND_COUNT = 12;

function htmlPage(title, body, head, icon) {
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>' + title + '</title>' +
    '<link rel="icon" type="image/png" href="' + (icon || '/favicon.png') + '">' +
    '<style>body{font:16px/1.5 system-ui,sans-serif;margin:32px;color:#222;background:#fff}a{display:inline-block;margin:0 16px 12px 0}' +
    'h1{font-size:28px}input,button{font:inherit;padding:6px 10px}</style>' + (head || '') + '</head><body>' + body + '</body></html>';
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
}

/* ------------------------------------------------- privacy protections */

/**
 * Routes that show what Nimbus's own request protections do. Both test sites
 * serve them. The top page is opened on 127.0.0.1 and embeds a pixel from
 * "localhost" (same server, another site), plus resources of nimbus:// pages.
 * Returns true when the request was one of them; `log` gets
 * { host, path, n, cookie, dnt, gpc } for each.
 */
function privacyRoutes(req, res, log) {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname.indexOf('/privacy/') !== 0) return false;
  const hostHeader = String(req.headers.host || '');
  const port = hostHeader.split(':')[1] || '80';
  const n = (url.searchParams.get('n') || '0').replace(/[^a-z0-9]/gi, '');
  log.push({ host: hostHeader.split(':')[0], path: url.pathname, n, cookie: req.headers.cookie || '', dnt: req.headers.dnt || '', gpc: req.headers['sec-gpc'] || '' });
  const html = (title, body, headers) => {
    res.writeHead(200, Object.assign({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }, headers || {}));
    res.end('<!doctype html><html lang="en"><head><meta charset="utf-8"><title>' + title + '</title><link rel="icon" href="data:,"></head><body>' + body + '</body></html>');
  };
  // Cookies a browser would send to another site: SameSite=None (Secure is accepted on localhost).
  const crossSite = '; Path=/; Max-Age=3600; SameSite=None; Secure';
  if (url.pathname === '/privacy/seed') {
    html('Privacy seed', '<h1>Seeded</h1>', { 'Set-Cookie': 'nimbus_tp=seed' + crossSite });
  } else if (url.pathname === '/privacy/echo') {
    html('Privacy echo', '<h1>Echo</h1><p id="cookie">' + escapeHtml(req.headers.cookie || '') + '</p>');
  } else if (url.pathname === '/privacy/pixel.png') {
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store', 'Set-Cookie': 'nimbus_px_' + n + '=1' + crossSite });
    res.end(FAVICON);
  } else if (url.pathname === '/privacy/top') {
    html('Privacy top',
      '<h1>Privacy top</h1><img id="px" alt="" src="http://localhost:' + port + '/privacy/pixel.png?n=' + n + '">' +
      '<iframe id="inner" title="inner" src="nimbus://newtab/"></iframe>' +
      '<script>(function () { var data = document.documentElement.dataset; var left = 4;' +
      'function done(key, value) { data[key] = value; left -= 1; if (!left) data.privacyDone = "1"; }' +
      'var px = document.getElementById("px"); function pixel() { done("privacyPixel", px.naturalWidth ? "loaded" : "failed"); }' +
      'if (px.complete) pixel(); else { px.onload = pixel; px.onerror = pixel; }' +
      'var script = document.createElement("script"); script.onload = function () { done("privacyScript", "loaded"); };' +
      'script.onerror = function () { done("privacyScript", "blocked"); }; script.src = "nimbus://shared/icons.js"; document.head.appendChild(script);' +
      'var link = document.createElement("link"); link.rel = "stylesheet"; link.onload = function () { done("privacyStyle", "loaded"); };' +
      'link.onerror = function () { done("privacyStyle", "blocked"); }; link.href = "nimbus://shared/tokens.css"; document.head.appendChild(link);' +
      'var quiet = document.createElement("script"); quiet.referrerPolicy = "no-referrer"; quiet.onload = function () { done("privacyQuiet", "loaded"); };' +
      'quiet.onerror = function () { done("privacyQuiet", "blocked"); }; quiet.src = "nimbus://shared/icons.js?quiet=1"; document.head.appendChild(quiet); })();</script>');
  } else {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  }
  return true;
}

/**
 * Check Nimbus's own request protections in one window, with real requests:
 * third-party cookies (both directions), the Do Not Track and Sec-GPC
 * headers, and that a web page cannot load anything from nimbus:// pages.
 *
 *   ui        the window's browser UI page
 *   go(url)   navigate the window's active tab, resolve its guest page
 *   port      the test site's port; log: what privacyRoutes recorded
 *   dnt       false: leave "Do Not Track" off and check that nothing is sent
 *   problems  console errors the blocked loads cause are taken out again
 *
 * The two privacy settings are left off, as they are by default.
 */
async function checkPrivacy(options) {
  const { ui, go, port, log, problems, label } = options;
  const withDnt = options.dnt !== false;
  const run = (options.tag || 'p') + Date.now().toString(36);
  const top = 'http://127.0.0.1:' + port;
  const other = 'http://localhost:' + port;
  const set = (patch) => ui.evaluate((value) => window.nimbus.settings.set(value), patch);
  const entry = (pathname, n) => log.filter((item) => item.path === pathname && item.n === n).pop();
  const firstProblem = problems.length;
  const load = async (n) => {
    const guest = await go(top + '/privacy/top?n=' + n);
    await waitFor(() => guest.evaluate(() => document.documentElement.dataset.privacyDone === '1'), label + ': the privacy page to finish its loads');
    return guest;
  };
  try {
    // Off (the default): the cookie of the other site travels, no DNT.
    await set({ doNotTrack: false, blockThirdPartyCookies: false });
    await go(other + '/privacy/seed?n=' + run);
    await load(run + 'a');
    assertEqual(entry('/privacy/pixel.png', run + 'a').cookie.indexOf('nimbus_tp=seed') !== -1, true, label + ': with the setting off the embedded site gets its cookie (the check can tell the difference)');
    assertEqual(entry('/privacy/top', run + 'a').dnt + '/' + entry('/privacy/top', run + 'a').gpc + '/' + entry('/privacy/pixel.png', run + 'a').dnt, '//', label + ': with the setting off no DNT or Sec-GPC header is sent');
    // On.
    await set(withDnt ? { doNotTrack: true, blockThirdPartyCookies: true } : { blockThirdPartyCookies: true });
    const guest = await load(run + 'b');
    const pixel = entry('/privacy/pixel.png', run + 'b');
    assert(pixel, label + ': the embedded pixel was requested');
    assertEqual(pixel.host + ' cookie=' + pixel.cookie, 'localhost cookie=', label + ': no cookie is sent to the embedded third-party site');
    const wanted = withDnt ? '1/1' : '/';
    assertEqual(entry('/privacy/top', run + 'b').dnt + '/' + entry('/privacy/top', run + 'b').gpc, wanted, label + ': DNT and Sec-GPC on the page request');
    assertEqual(pixel.dnt + '/' + pixel.gpc, wanted, label + ': DNT and Sec-GPC on the third-party request');
    const data = await guest.evaluate(() => Object.assign({}, document.documentElement.dataset));
    assertEqual(data.privacyPixel, 'loaded', label + ': the third-party image itself still loads');
    assertEqual([data.privacyScript, data.privacyStyle, data.privacyQuiet].join(), 'blocked,blocked,blocked', label + ': a web page cannot load a script or a style sheet from nimbus://, with or without a referrer');
    assertEqual(JSON.stringify(guest.frames().map((frame) => frame.url()).filter((address) => /^nimbus:/i.test(address))), '[]', label + ': a web page cannot embed a nimbus:// page');
    // The first-party page of that site still has its own cookie, and the pixel's Set-Cookie was dropped.
    const echo = await go(other + '/privacy/echo?n=' + run);
    const cookies = await echo.evaluate(() => document.getElementById('cookie').textContent);
    assert(cookies.indexOf('nimbus_tp=seed') !== -1, label + ': first-party cookies are untouched', cookies);
    assert(cookies.indexOf('nimbus_px_' + run + 'a=1') !== -1, label + ': the cookie set while the setting was off is there', cookies);
    assert(cookies.indexOf('nimbus_px_' + run + 'b=1') === -1, label + ': a third-party Set-Cookie is not stored', cookies);
    assertEqual(entry('/privacy/echo', run).dnt, withDnt ? '1' : '', label + ': DNT on a first-party page of the other site');
  } finally {
    await set(withDnt ? { doNotTrack: false, blockThirdPartyCookies: false } : { blockThirdPartyCookies: false }).catch(() => {});
    // The loads Nimbus refuses are reported by the page's console; that is the expected outcome here.
    for (let i = problems.length - 1; i >= firstProblem; i -= 1) {
      if (/Failed to load resource|nimbus:\/\//.test(problems[i].text) && /privacy\/top/.test(problems[i].where)) problems.splice(i, 1);
    }
  }
}

/**
 * Start the local site. Resolves { base, port, requests, close(), releaseSlow() }.
 * `requests` records every request (path + selected headers).
 */
async function startServer(port) {
  const requests = [];
  const privacyLog = [];
  const slowWaiters = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    if (privacyRoutes(req, res, privacyLog)) return;
    const url = new URL(req.url, 'http://127.0.0.1');
    requests.push({ path: url.pathname, search: url.search, dnt: req.headers.dnt || '', userAgent: req.headers['user-agent'] || '', cookie: req.headers.cookie || '' });
    const send = (status, type, body, headers) => {
      res.writeHead(status, Object.assign({ 'Content-Type': type, 'Cache-Control': 'no-store' }, headers || {}));
      res.end(body);
    };
    const page = (title, body, head, icon) => send(200, 'text/html; charset=utf-8', htmlPage(title, body, head, icon));

    if (url.pathname === '/favicon.png' || url.pathname === '/favicon.ico') {
      send(200, 'image/png', FAVICON);
    } else if (/^\/icon\/[a-z-]+\.png$/.test(url.pathname)) {
      const colour = siteColour(url.pathname.slice(6, -4));
      send(200, 'image/png', solidPng(colour[0], colour[1], colour[2]));
    } else if (url.pathname === '/') {
      page('Nimbus Test Home',
        '<h1>Nimbus test home</h1><p>A small local site for the end-to-end test.</p>' +
        '<p><a id="link-second" href="/second">Second page</a>' +
        '<a id="link-blank" href="/blank-target" target="_blank">Opens in a new tab</a>' +
        '<a id="link-long" href="/long">Long read</a>' +
        '<a id="link-form" href="/form">Form</a>' +
        '<a id="link-download" href="/download">Download a file</a>' +
        '<a id="link-slow" href="/slow-download">Download a slow file</a></p>' +
        '<p>Stratus, cumulus, cirrus and nimbus are four of the cloud genera.</p>');
    } else if (url.pathname === '/second') {
      page('Second Page', '<h1>Second page</h1><p><a id="link-home" href="/">Back to the test home</a></p>');
    } else if (url.pathname === '/blank-target') {
      page('Opened In New Tab', '<h1>Opened in a new tab</h1>');
    } else if (url.pathname === '/long') {
      let body = '<h1>Long read</h1>';
      for (let i = 1; i <= 60; i += 1) {
        body += '<p>Paragraph ' + i + '. Clouds drift across the valley while the weather station keeps counting. ' +
          (i % 5 === 0 ? 'Here is the marker word ' + FIND_WORD + ' for find in page. ' : '') +
          'Altocumulus sheets thin out towards evening and the ridge clears.</p>';
      }
      page('Long Read', body);
    } else if (url.pathname === '/form') {
      page('Form Page', '<h1>Form</h1><form id="form" action="/form-result" method="get">' +
        '<label>Message <input id="message" name="message" type="text"></label> ' +
        '<button id="submit" type="submit">Send</button></form>');
    } else if (url.pathname === '/form-result') {
      page('Form Result', '<h1>Form result</h1><p id="echo">' + escapeHtml(url.searchParams.get('message') || '') + '</p>');
    } else if (url.pathname === '/permission') {
      page('Permission Page', '<h1>Permissions</h1><button id="ask" type="button">Ask to send notifications</button><p id="result">idle</p>' +
        '<script>document.getElementById("ask").addEventListener("click", function () {' +
        'document.getElementById("result").textContent = "asking";' +
        'Notification.requestPermission().then(function (value) { document.getElementById("result").textContent = value; },' +
        'function (error) { document.getElementById("result").textContent = "error: " + error; }); });</script>');
    } else if (url.pathname === '/search') {
      const q = url.searchParams.get('q') || '';
      page('Results: ' + escapeHtml(q), '<h1>Search results</h1><p id="query">' + escapeHtml(q) + '</p>');
    } else if (url.pathname === '/suggest') {
      const q = url.searchParams.get('q') || '';
      send(200, 'application/json', JSON.stringify([q, [q + ' forecast', q + ' radar', q + ' tomorrow']]));
    } else if (url.pathname === '/download') {
      send(200, 'application/octet-stream', Buffer.alloc(4096, 'n'), { 'Content-Disposition': 'attachment; filename="nimbus-e2e-report.txt"' });
    } else if (url.pathname === '/slow-download') {
      // 64 KB announced; the second half is held back until releaseSlow().
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(65536),
        'Content-Disposition': 'attachment; filename="nimbus-slow-archive.bin"',
        'Cache-Control': 'no-store'
      });
      res.write(Buffer.alloc(32768, 's'));
      slowWaiters.push(() => {
        try {
          res.end(Buffer.alloc(32768, 's'));
        } catch (err) {
          // the download was cancelled
        }
      });
    } else if (url.pathname === '/sign-in') {
      // "Signs in": a persistent cookie from the server, plus localStorage and
      // an IndexedDB record written by the page (the profile isolation and
      // cloning probes).
      const who = (url.searchParams.get('as') || 'someone').replace(/[^a-z0-9-]/gi, '');
      send(200, 'text/html; charset=utf-8', htmlPage('Signed In', '<h1>Signed in</h1><p id="who">' + who + '</p>' +
        '<script>(function () { var who = ' + JSON.stringify(who) + ';' +
        'localStorage.setItem("nimbus-probe", who);' +
        'var open = indexedDB.open("nimbus-probe", 1);' +
        'open.onupgradeneeded = function () { open.result.createObjectStore("kv"); };' +
        'open.onsuccess = function () { var tx = open.result.transaction("kv", "readwrite"); tx.objectStore("kv").put(who, "who");' +
        'tx.oncomplete = function () { open.result.close(); document.documentElement.setAttribute("data-ready", "1"); }; };' +
        'open.onerror = function () { document.documentElement.setAttribute("data-ready", "error"); }; })();</script>'),
      { 'Set-Cookie': 'nimbus_user=' + who + '; Path=/; Max-Age=604800' });
    } else if (url.pathname === '/account') {
      // Reports what this browser profile holds: the cookie as the server
      // received it, the localStorage value and the IndexedDB record.
      const match = /(?:^|;\s*)nimbus_user=([^;]*)/.exec(req.headers.cookie || '');
      page('Account', '<h1>Account</h1><p>Cookie: <span id="cookie">' + escapeHtml(match ? match[1] : 'none') + '</span></p>' +
        '<p>localStorage: <span id="ls">…</span></p><p>IndexedDB: <span id="idb">…</span></p>' +
        '<script>(function () { document.getElementById("ls").textContent = localStorage.getItem("nimbus-probe") || "none";' +
        'var out = document.getElementById("idb"); function done(value) { out.textContent = value; document.documentElement.setAttribute("data-ready", "1"); }' +
        'var open = indexedDB.open("nimbus-probe", 1); var fresh = false;' +
        'open.onupgradeneeded = function () { fresh = true; open.result.createObjectStore("kv"); };' +
        'open.onsuccess = function () { if (fresh) { open.result.close(); done("none"); return; }' +
        'var request = open.result.transaction("kv", "readonly").objectStore("kv").get("who");' +
        'request.onsuccess = function () { open.result.close(); done(request.result || "none"); };' +
        'request.onerror = function () { done("error"); }; };' +
        'open.onerror = function () { done("error"); }; })();</script>');
    } else if (/^\/page\/\d+$/.test(url.pathname)) {
      const n = url.pathname.split('/')[2];
      page('Page ' + n, '<h1>Page ' + n + '</h1><p>One of many tabs.</p>');
    } else if (/^\/site\/[a-z-]+$/.test(url.pathname)) {
      const name = url.pathname.split('/')[2];
      const label = name.replace(/(^|-)([a-z])/g, (m, dash, ch) => (dash ? ' ' : '') + ch.toUpperCase());
      page(label, '<h1>' + label + '</h1><p>A page about ' + label.toLowerCase() + '.</p>' +
        '<p>Stratus, cumulus, cirrus and nimbus are four of the cloud genera. Each one tells you something about the air above.</p>' +
        '<p><a href="/">Test home</a><a href="/long">Long read</a></p>', '', '/icon/' + name + '.png');
    } else {
      send(404, 'text/html; charset=utf-8', htmlPage('Not Found', '<h1>404</h1>'));
    }
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port || 0, '127.0.0.1', resolve);
  });
  const actual = server.address().port;
  return {
    base: 'http://127.0.0.1:' + actual,
    port: actual,
    requests,
    privacyLog,
    releaseSlow() {
      while (slowWaiters.length) slowWaiters.shift()();
    },
    close() {
      while (slowWaiters.length) slowWaiters.shift()();
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(() => resolve()));
    }
  };
}

/* ---------------------------------------------------------------- launcher */

// Chromium's own log lines ("[pid:date:LEVEL:file:line] …") and the Node
// inspector banner Playwright causes are environment noise, not app output.
function isHostNoise(line) {
  return /^\[\d+:\d+\/\d+\.\d+:(ERROR|WARNING|INFO|VERBOSE\d*|FATAL):/.test(line) ||
    /^(Debugger listening on|Debugger attached|Debugger ending on|For help, see: https:\/\/nodejs\.org|Waiting for the debugger to disconnect)/.test(line) ||
    /^\s*$/.test(line);
}

/**
 * Launch Nimbus. `problems` (shared array) receives every console error,
 * page error and main-process error seen during the run.
 *
 * Options: userDataDir, problems, args (e.g. ['--profile=<id>']), env, and
 * expect: 'picker' when the app is expected to start with the stand-alone
 * Profiles window instead of a browser window (`ui` is then that window).
 */
async function launch(options) {
  const { _electron } = requirePlaywright();
  const problems = options.problems;
  // The app may not open a window before Playwright is connected to it: see hold-ready.js.
  const args = ['-r', HOLD_READY, ROOT, '--no-sandbox', '--user-data-dir=' + options.userDataDir, '--force-device-scale-factor=1'].concat(options.args || []);
  const app = await _electron.launch({
    executablePath: require(path.join(ROOT, 'node_modules', 'electron')),
    args,
    env: Object.assign({}, process.env, { LANG: 'en_GB.UTF-8', LC_ALL: 'en_GB.UTF-8', TZ: 'Europe/London' }, options.env || {})
  });
  await app.evaluate(() => global.__nimbusTestReleaseReady());

  let stderrBuffer = '';
  const verbose = process.env.NIMBUS_TEST_VERBOSE === '1';
  app.process().on('exit', (code, signal) => {
    if (verbose || (code !== 0 && code !== null) || signal) console.log('  [app exited: code ' + code + ', signal ' + signal + ']');
  });
  app.process().stderr.on('data', (chunk) => {
    if (verbose) process.stdout.write(String(chunk).replace(/^/gm, '  [stderr] '));
    stderrBuffer += String(chunk);
    const lines = stderrBuffer.split('\n');
    stderrBuffer = lines.pop();
    for (const line of lines) {
      if (!isHostNoise(line)) problems.push({ where: 'main stderr', text: line });
    }
  });

  const watch = (page) => {
    if (page.__nimbusWatched) return;
    page.__nimbusWatched = true;
    page.on('console', (message) => {
      if (message.type() !== 'error') return;
      problems.push({ where: 'console.error in ' + page.url(), text: message.text() });
    });
    page.on('pageerror', (error) => {
      problems.push({ where: 'uncaught exception in ' + page.url(), text: String(error && error.stack ? error.stack : error) });
    });
    page.on('crash', () => {
      problems.push({ where: 'renderer crash', text: page.url() });
    });
  };
  app.context().on('page', watch);
  app.on('window', watch);
  for (const page of app.context().pages()) watch(page);

  // Main process: uncaught exceptions, unhandled rejections and console.error.
  await app.evaluate(() => {
    global.__nimbusTestErrors = [];
    const record = (kind, value) => {
      const text = value && value.stack ? value.stack : String(value);
      global.__nimbusTestErrors.push(kind + ': ' + text);
    };
    process.on('uncaughtException', (error) => record('uncaughtException', error));
    process.on('unhandledRejection', (reason) => record('unhandledRejection', reason));
    const original = console.error.bind(console);
    console.error = (...items) => {
      record('console.error', items.map((item) => (item && item.stack ? item.stack : String(item))).join(' '));
      original(...items);
    };
  });

  // Not app.firstWindow(): the background page of an extension counts as a
  // window for Playwright, and Nimbus loads one of its own into a profile
  // before the profile's first browser window (src/main/guard.js).
  const wanted = options.expect === 'picker' ? /^nimbus:\/\/profiles\/\?picker=1/ : /renderer\/index\.html(\?|#|$)/;
  const ui = await waitFor(() => app.windows().find((page) => !page.isClosed() && wanted.test(page.url())) || null,
    'the first ' + (options.expect === 'picker' ? 'Profiles' : 'browser') + ' window', { timeout: 30000 });
  watch(ui);
  await ui.waitForLoadState('domcontentloaded');
  if (options.expect === 'picker') {
    await waitFor(() => ui.evaluate(() => document.querySelectorAll('#grid .profile-card').length > 0), 'the Profiles window to list the profiles');
  } else {
    await waitFor(() => ui.evaluate(() => !!(window.NB && window.NB.tabs && window.NB.tabs.active())), 'the browser UI to create its first tab');
  }

  async function drainMainErrors() {
    let list = [];
    try {
      list = await app.evaluate(() => (global.__nimbusTestErrors || []).splice(0));
    } catch (err) {
      // the app has already quit
    }
    for (const text of list) problems.push({ where: 'main process', text });
  }

  async function close() {
    await drainMainErrors();
    const child = app.process();
    const closed = app.close().catch(() => {});
    const timer = sleep(15000).then(() => 'timeout');
    if ((await Promise.race([closed, timer])) === 'timeout') {
      problems.push({ where: 'test harness', text: 'the app did not quit within 15 s and was killed' });
      try {
        child.kill('SIGKILL');
      } catch (err) {
        // already gone
      }
    }
    await sleep(200);
    if (stderrBuffer && !isHostNoise(stderrBuffer)) problems.push({ where: 'main stderr', text: stderrBuffer });
    stderrBuffer = '';
  }

  return { app, ui, close, drainMainErrors };
}

/* ------------------------------------------------------------- UI helpers */

function makeDriver(app, ui) {
  /** Tabs as the browser UI sees them. */
  function tabs(page) {
    return (page || ui).evaluate(() => window.NB.tabs.list.map((t) => ({
      id: t.id,
      url: t.url,
      title: window.NB.tabs.titleOf(t),
      pinned: !!t.pinned,
      active: t.id === window.NB.tabs.activeId,
      loading: !!t.loading,
      loaded: !!t.webview,
      favicon: t.favicon || '',
      canBack: !!t.canBack,
      canForward: !!t.canForward,
      zoom: t.zoom
    })));
  }

  async function activeTab(page) {
    const list = await tabs(page);
    return list.find((t) => t.active) || null;
  }

  /** Every <webview> guest Playwright knows about. */
  function guests() {
    return app.context().pages().filter((page) => !page.isClosed() && !/^file:/.test(page.url()) && page.url() !== '');
  }

  /** Browser UI pages (one per browser window; the Profiles window is not one). */
  function uiPages() {
    return app.windows().filter((page) => !page.isClosed() && /renderer\/index\.html(\?|#|$)/.test(page.url()));
  }

  /**
   * The browser UI page of a window of the profile called `name` (private or
   * normal, default normal), once its UI has started.
   */
  function windowOf(name, options) {
    const wantPrivate = !!(options && options.isPrivate);
    return waitFor(async () => {
      for (const page of uiPages()) {
        const info = await page.evaluate(() => (window.NB && window.NB.tabs && window.NB.tabs.active() && window.NB.profile
          ? { name: window.NB.profile.name, isPrivate: !!window.NB.isPrivate } : null)).catch(() => null);
        if (info && info.name === name && info.isPrivate === wantPrivate) return page;
      }
      return null;
    }, 'a ' + (wantPrivate ? 'private ' : '') + 'window of the profile ' + JSON.stringify(name), { timeout: (options && options.timeout) || 20000 });
  }

  /** The stand-alone Profiles window (start-up picker), once its cards are rendered. */
  function pickerWindow(options) {
    return waitFor(async () => {
      for (const page of app.windows()) {
        if (page.isClosed() || !/^nimbus:\/\/profiles\/\?picker=1/.test(page.url())) continue;
        const ready = await page.evaluate(() => document.querySelectorAll('#grid .profile-card').length > 0).catch(() => false);
        if (ready) return page;
      }
      return null;
    }, 'the stand-alone Profiles window', { timeout: (options && options.timeout) || 20000 });
  }

  /** The Playwright page of the active tab of a window (default: the first window). */
  async function activeGuest(page) {
    const host = page || ui;
    const token = 'e2e-' + Date.now() + '-' + Math.random().toString(36).slice(2);
    return waitFor(async () => {
      await host.evaluate((value) => {
        const tab = window.NB.tabs.active();
        return tab && tab.webview && tab.ready ? tab.webview.executeJavaScript('window.__e2eToken = ' + JSON.stringify(value) + '; true') : false;
      }, token);
      for (const guest of guests()) {
        const match = await guest.evaluate((value) => window.__e2eToken === value, token).catch(() => false);
        if (match) return guest;
      }
      return null;
    }, 'the active tab to be reachable', { timeout: 15000, interval: 150 });
  }

  /** Wait until the active tab shows `url` (exact string, or a RegExp), has loaded, and return its guest page. */
  async function waitForActive(url, page) {
    const host = page || ui;
    const matches = (value) => (url instanceof RegExp ? url.test(value) : value === url);
    let seen = null;
    try {
      await waitFor(async () => {
        seen = await activeTab(host);
        return seen && matches(seen.url) && !seen.loading && seen.loaded;
      }, 'the active tab to finish loading ' + url, { timeout: 15000 });
    } catch (err) {
      err.message += '; active tab: ' + JSON.stringify(seen && { url: seen.url, title: seen.title, loading: seen.loading, loaded: seen.loaded });
      throw err;
    }
    const guest = await activeGuest(host);
    await guest.waitForLoadState('load').catch(() => {});
    return guest;
  }

  /**
   * Press a key in a window's browser UI through Electron's own input
   * injection. Used for keys whose handler moves focus into the page (Enter in
   * the address bar, Escape): Playwright waits for the key-up to be
   * acknowledged by the document it was aimed at, and when focus has already
   * moved into the <webview> that acknowledgement can be lost, which would
   * stall the test although the app is fine.
   */
  async function key(name, page) {
    const win = await app.browserWindow(page || ui);
    await win.evaluate((browserWindow, keyCode) => {
      const contents = browserWindow.webContents;
      contents.sendInputEvent({ type: 'keyDown', keyCode });
      if (keyCode === 'Enter') contents.sendInputEvent({ type: 'char', keyCode: '\r' });
      contents.sendInputEvent({ type: 'keyUp', keyCode });
    }, name);
    await sleep(60);
  }

  /**
   * Put text in the address bar and press Enter. With { type: true } the text
   * is typed key by key and whatever the address bar makes of it is accepted
   * (inline autocomplete included). Otherwise the text is inserted in one go
   * and Delete drops any inline completion, the way a person does who wants
   * exactly the address they entered.
   */
  async function omnibox(text, options) {
    const o = options || {};
    const host = o.page || ui;
    await host.locator('#omnibox').click();
    if (o.type) {
      await host.locator('#omnibox-input').fill('');
      await host.keyboard.type(text, { delay: 5 });
    } else {
      await host.locator('#omnibox-input').fill(text);
      await host.keyboard.press('Delete');
    }
    await key('Enter', host);
  }

  /** Navigate the active tab through the address bar and wait for it. */
  async function go(url, page) {
    await omnibox(url, { page });
    return waitForActive(url, page);
  }

  /**
   * The 'command' pathway: click the application-menu item that carries the
   * accelerator, exactly what the OS does when the shortcut is pressed.
   */
  function menuCommand(label) {
    return app.evaluate(({ Menu, BrowserWindow }, wanted) => {
      const find = (items) => {
        for (const item of items) {
          if (item.label === wanted && !item.submenu) return item;
          if (item.submenu) {
            const hit = find(item.submenu.items);
            if (hit) return hit;
          }
        }
        return null;
      };
      const item = find(Menu.getApplicationMenu().items);
      if (!item) throw new Error('no application menu item labelled ' + wanted);
      const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
      item.click({}, win, win.webContents);
      return true;
    }, label);
  }

  /** Same pathway, but aimed at one window. */
  function menuCommandIn(label, title) {
    return app.evaluate(({ Menu, BrowserWindow }, input) => {
      const find = (items) => {
        for (const item of items) {
          if (item.label === input.label && !item.submenu) return item;
          if (item.submenu) {
            const hit = find(item.submenu.items);
            if (hit) return hit;
          }
        }
        return null;
      };
      const item = find(Menu.getApplicationMenu().items);
      const win = BrowserWindow.getAllWindows().find((w) => w.getTitle().indexOf(input.title) !== -1);
      if (!item || !win) throw new Error('no menu item or window for ' + JSON.stringify(input));
      item.click({}, win, win.webContents);
      return true;
    }, { label, title });
  }

  /**
   * Native menus cannot be clicked from a test, so the OS part is replaced:
   * the next Menu.popup() "clicks" the row with this label (or dismisses the
   * menu when there is none). The labels shown are kept for assertions.
   */
  function pickFromNextNativeMenu(label) {
    return app.evaluate(({ Menu }, wanted) => {
      if (!global.__nimbusMenuStub) {
        global.__nimbusMenuStub = { queue: [], shown: [] };
        Menu.prototype.popup = function (options) {
          const stub = global.__nimbusMenuStub;
          const labels = this.items.filter((item) => item.type !== 'separator' && item.visible !== false).map((item) => item.label);
          stub.shown.push(labels);
          const pick = stub.queue.shift();
          const item = pick ? this.items.find((entry) => entry.label === pick && entry.enabled !== false) : null;
          setTimeout(() => {
            if (item) item.click({}, options && options.window, options && options.window && options.window.webContents);
            if (options && typeof options.callback === 'function') options.callback();
          }, 30);
        };
      }
      global.__nimbusMenuStub.queue.push(wanted);
      return true;
    }, label);
  }

  function nativeMenusShown() {
    return app.evaluate(() => (global.__nimbusMenuStub ? global.__nimbusMenuStub.shown : []));
  }

  /**
   * Open a private window the way a person does (app menu → "New private
   * window") and return the Playwright page of its browser UI.
   */
  async function openPrivateWindow() {
    const known = new Set(app.windows());
    await ui.locator('#btn-menu').click();
    await waitFor(() => popoverOpen('app-menu'), 'the app menu');
    await ui.locator('.menu-row', { hasText: 'New private window' }).click();
    const page = await waitFor(() => app.windows().find((candidate) => !known.has(candidate) && /renderer\/index\.html$/.test(candidate.url())) || null,
      'the private window to open', { timeout: 20000 });
    await page.waitForLoadState('domcontentloaded');
    await waitFor(() => page.evaluate(() => !!(window.NB && window.NB.tabs && window.NB.tabs.active())), 'the private window UI to start');
    return page;
  }

  /** Settings as the store holds them (through the real IPC). */
  function settings() {
    return ui.evaluate(() => window.nimbus.settings.get());
  }

  /** Is a popover with this id open in the browser UI? */
  function popoverOpen(id, page) {
    return (page || ui).evaluate((wanted) => window.NB.pop.isOpen(wanted), id);
  }

  return {
    tabs, activeTab, guests, uiPages, windowOf, pickerWindow, activeGuest, waitForActive, key, omnibox, go, menuCommand, menuCommandIn,
    pickFromNextNativeMenu, nativeMenusShown, openPrivateWindow, settings, popoverOpen
  };
}

/* ------------------------------------------------- extension package helpers */

/**
 * Build a zip archive with zlib only. Entries: { name, data, store?, mode?,
 * declaredSize?, crc?, flags? }. `mode` is a unix mode (0o120777 makes a
 * symbolic link entry); `declaredSize` and `crc` let a test write an archive
 * that lies about its contents.
 */
function makeZip(entries) {
  const zlib = require('zlib');
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.isBuffer(entry.name) ? entry.name : Buffer.from(String(entry.name), 'utf8');
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data === undefined ? '' : String(entry.data), 'utf8');
    const method = entry.store ? 0 : 8;
    const body = method === 0 ? data : zlib.deflateRawSync(data);
    const crc = entry.crc === undefined ? zlib.crc32(data) >>> 0 : entry.crc >>> 0;
    const size = entry.declaredSize === undefined ? data.length : entry.declaredSize;
    const flags = entry.flags === undefined ? 0x0800 : entry.flags;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, body);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // made by: unix
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(((entry.mode === undefined ? 0o100644 : entry.mode) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + body.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat(locals.concat([directory, end]));
}

/** Zip entries for every file under `dir` (optionally under a folder name inside the archive). */
function zipEntriesOf(dir, prefix) {
  const out = [];
  const walk = (current, rel) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = path.join(current, entry.name);
      const name = rel ? rel + '/' + entry.name : entry.name;
      if (entry.isDirectory()) walk(full, name);
      else out.push({ name: (prefix ? prefix + '/' : '') + name, data: fs.readFileSync(full) });
    }
  };
  walk(dir, '');
  return out;
}

/** The Chromium extension id of a DER public key. */
function extensionIdOf(publicKeyDer) {
  const hash = require('crypto').createHash('sha256').update(publicKeyDer).digest();
  let id = '';
  for (let i = 0; i < 16; i += 1) id += String.fromCharCode(97 + (hash[i] >> 4)) + String.fromCharCode(97 + (hash[i] & 15));
  return id;
}

function protoVarint(value) {
  const bytes = [];
  let rest = value;
  while (rest >= 0x80) {
    bytes.push((rest % 0x80) | 0x80);
    rest = Math.floor(rest / 0x80);
  }
  bytes.push(rest);
  return Buffer.from(bytes);
}

function protoBytes(field, data) {
  return Buffer.concat([protoVarint(field * 8 + 2), protoVarint(data.length), data]);
}

/**
 * Wrap a zip in a CRX3 container signed with a fresh RSA key, the way
 * Chromium's packer does (CrxFileHeader with one sha256_with_rsa proof and
 * the signed_header_data naming the id). Returns { crx, publicKey, id }.
 */
function makeCrx3(zip) {
  const crypto = require('crypto');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const crxId = crypto.createHash('sha256').update(der).digest().subarray(0, 16);
  const signedData = protoBytes(1, crxId);
  const length = Buffer.alloc(4);
  length.writeUInt32LE(signedData.length, 0);
  const signature = crypto.sign('sha256', Buffer.concat([Buffer.from('CRX3 SignedData\0', 'latin1'), length, signedData, zip]), privateKey);
  const header = Buffer.concat([
    protoBytes(2, Buffer.concat([protoBytes(1, der), protoBytes(2, signature)])),
    protoBytes(10000, signedData)
  ]);
  const prefix = Buffer.alloc(12);
  prefix.write('Cr24', 0, 'latin1');
  prefix.writeUInt32LE(3, 4);
  prefix.writeUInt32LE(header.length, 8);
  return { crx: Buffer.concat([prefix, header, zip]), publicKey: der, id: extensionIdOf(der) };
}

/** A CRX2 container (older format: key and signature lengths, then both, then the zip). */
function makeCrx2(zip) {
  const crypto = require('crypto');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const signature = crypto.sign('sha1', zip, privateKey);
  const prefix = Buffer.alloc(16);
  prefix.write('Cr24', 0, 'latin1');
  prefix.writeUInt32LE(2, 4);
  prefix.writeUInt32LE(der.length, 8);
  prefix.writeUInt32LE(signature.length, 12);
  return { crx: Buffer.concat([prefix, der, signature, zip]), publicKey: der, id: extensionIdOf(der) };
}

module.exports = {
  ROOT, FIND_WORD, FIND_COUNT, sleep, waitFor, assert, assertEqual, tempDir, closedPort, startServer, privacyRoutes, checkPrivacy, launch, makeDriver,
  makeZip, zipEntriesOf, makeCrx3, makeCrx2, extensionIdOf, solidPng
};
