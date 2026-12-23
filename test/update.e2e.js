'use strict';

/**
 * Checks for self-update (src/main/loader.js, update-core.js, updater.js,
 * scripts/make-release.js). Called from test/e2e.js.
 *
 * GitHub is never contacted. The app is started with
 * NIMBUS_TEST_UPDATE_URL=http://127.0.0.1:<port>, which an unpackaged build
 * honours (a packaged one does not read it) and which may only name this
 * machine; the server below then plays the releases of the repository: a
 * manifest behind a redirect, as GitHub serves it, and the packages.
 * "Restart" in these runs only quits (NIMBUS_TEST_UPDATE_NO_RELAUNCH), and
 * the test starts the app again itself.
 *
 * The packages are real ones: scripts/make-release.js run on a copy of the
 * working tree whose version is raised and which carries a marker, so that
 * "the new code runs" can be seen in the main process and on a page.
 *
 * NIMBUS_E2E_UPDATE_SHOTS=<folder> also saves pictures of the Settings
 * section in three of its states.
 */

const fs = require('fs');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { ROOT, sleep, waitFor, assert, assertEqual, tempDir, makeZip } = require('./lib');
const core = require('../src/main/update-core');
const unzip = require('../src/main/unzip');
const { buildRelease } = require('../scripts/make-release');

const ELECTRON = String(require(path.join(ROOT, 'node_modules', 'electron', 'package.json')).version);
const BUNDLED = String(require(path.join(ROOT, 'package.json')).version);

/*
 * No step below may name a version outright: the releases it publishes are
 * counted from the version package.json has today (the "bundled" one), so
 * the suite does not change when that version is raised.
 */
if (!core.parseVersion(BUNDLED)) throw new Error('package.json version ' + JSON.stringify(BUNDLED) + ' is not MAJOR.MINOR.PATCH');
const MAX_PART = 999999; // update-core.js: a part of a version has at most six digits

/** The n-th version after the bundled one (n from 1 to 7), in rising order. */
function upFrom(n) {
  const [major, minor, patch] = core.parseVersion(BUNDLED);
  if (patch + 7 <= MAX_PART) return major + '.' + minor + '.' + (patch + n);
  if (minor < MAX_PART) return major + '.' + (minor + 1) + '.' + n;
  return (major + 1) + '.0.' + n;
}
const V1 = upFrom(1), V2 = upFrom(2), V5 = upFrom(5), V6 = upFrom(6), V7 = upFrom(7);

/** A version older than the bundled one; null only for 0.0.0, which has none. */
const OLDER = (() => {
  const parts = core.parseVersion(BUNDLED);
  for (let i = 2; i >= 0; i -= 1) {
    if (parts[i] > 0) {
      parts[i] -= 1;
      return parts.join('.');
    }
  }
  return null;
})();

/** Names of staged versions as listDir() gives them (sorted as text, so 1.0.10 comes before 1.0.9). */
const dirNames = (...versions) => versions.slice().sort().join();
/** `text` as the source of a regular expression that matches exactly it. */
const literal = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** An Electron version that is not the installed one. */
const OTHER_ELECTRON = (parseInt(ELECTRON, 10) + 1) + '.0.0';

const SHOTS = process.env.NIMBUS_E2E_UPDATE_SHOTS || '';
const TAGLINE = 'A calm, personal web browser.';

/* -------------------------------------------------------------- unit checks */

function unitChecks(scratchDirs) {
  /* versions */
  assertEqual(JSON.stringify(core.parseVersion('1.20.3')), '[1,20,3]', 'a version is three numbers');
  for (const bad of ['1.0', '1.0.0.0', 'v1.0.0', '1.0.0-beta', '1.0.0+5', '01.0.0', '1.0.x', '', ' 1.0.0', '1.0.0\n', null, 100, '1.0.1234567', '../1.0.0']) {
    assertEqual(core.parseVersion(bad), null, 'not a version: ' + JSON.stringify(bad));
  }
  assertEqual(core.compareVersions('1.0.0', '1.0.0'), 0, 'equal versions');
  assertEqual(core.compareVersions('1.0.10', '1.0.9'), 1, 'numbers, not strings: 1.0.10 is after 1.0.9');
  assertEqual(core.compareVersions('1.9.9', '2.0.0'), -1, 'major wins');
  assertEqual(core.compareVersions('1.2.0', '1.10.0'), -1, 'minor compared as a number');
  assertEqual(core.compareVersions('1.0.0', 'junk'), null, 'no order with something that is not a version');
  assert(core.isNewer('1.0.1', '1.0.0') && !core.isNewer('1.0.0', '1.0.0') && !core.isNewer('0.9.9', '1.0.0'), 'newer means strictly newer');
  assert(!core.isNewer('junk', '1.0.0') && !core.isNewer('1.0.1', 'junk'), 'nothing is newer than, or older than, junk');

  /* manifest */
  const sha = 'a'.repeat(64);
  const good = { format: 1, version: '1.0.1', electron: '45.4.1', payload: 'nimbus-app-1.0.1.zip', size: 1000, sha256: sha, notes: core.RELEASES_URL + '/tag/v1.0.1' };
  const cleaned = core.cleanManifest(good);
  assert(cleaned && cleaned.version === '1.0.1' && cleaned.loaderApi === 1 && cleaned.notes === good.notes, 'a well-formed manifest is accepted', cleaned);
  const broken = [
    { format: 2 }, { version: '1.0' }, { electron: 'latest' }, { payload: 'other.zip' }, { payload: '../nimbus-app-1.0.1.zip' },
    { payload: 'https://example.com/nimbus-app-1.0.1.zip' }, { size: 0 }, { size: -5 }, { size: 1.5 }, { size: '1000' },
    { sha256: 'A'.repeat(64) }, { sha256: 'abc' }, { loaderApi: 0 }, { loaderApi: 'x' }
  ];
  for (const change of broken) {
    assertEqual(core.cleanManifest(Object.assign({}, good, change)), null, 'a manifest with ' + JSON.stringify(change) + ' is refused');
  }
  for (const junk of [null, [], 'text', 5]) assertEqual(core.cleanManifest(junk), null, 'not a manifest: ' + JSON.stringify(junk));
  assertEqual(core.cleanManifest(Object.assign({}, good, { notes: 'https://evil.example/' })).notes, '', 'a release page elsewhere is dropped, not opened');
  assertEqual(core.cleanManifest(Object.assign({}, good, { loaderApi: 2 })).loaderApi, 2, 'a manifest may ask for a newer loader');

  /* file names an update may contain */
  for (const name of ['package.json', 'src/main/main.js', 'src/pages/common/page.css', 'src/renderer/js/a_b-c.1.js']) {
    assert(core.isPayloadName(name), 'allowed in an update: ' + name);
  }
  for (const name of ['evil.js', 'node_modules/x/index.js', 'src', 'src/', 'src/../x.js', '../src/x.js', '/src/x.js', 'src//x.js', 'src/a b.js',
    'src/x.js:stream', 'src/con.js', 'src/NUL', 'src/a/lpt1.txt', 'src/x.', 'src/.hidden', 'C:/src/x.js', 'src\\x.js', 'SRC/x.js', 'package.json/x']) {
    assert(!core.isPayloadName(name), 'not allowed in an update: ' + name);
  }

  /* the loader's decision */
  const staged = (version, electron) => ({ version, dir: '/x/' + version, entry: '/x/' + version + '/src/main/main.js', electron: electron || ELECTRON, sha256: sha });
  const decide = (state, list, bundled) => core.decide({ bundledVersion: bundled || '1.0.0', electron: ELECTRON, state, staged: list });
  let d = decide(null, []);
  assert(d.run === null && !d.changed, 'nothing staged: the bundled code, and nothing written', d);
  d = decide(null, [staged('1.0.1'), staged('1.0.3'), staged('1.0.2')]);
  assert(d.run.version === '1.0.3' && d.changed && d.state.boot.version === '1.0.3' && d.state.boot.status === 'pending', 'the newest staged version runs and is marked pending first', d);
  d = decide({ format: 1, boot: { version: '1.0.3', status: 'good' }, failed: [] }, [staged('1.0.3')]);
  assert(d.run.version === '1.0.3' && !d.changed && d.state.boot.status === 'good', 'a version that reached "good" runs again without a new mark', d);
  d = decide(null, [staged('1.0.0'), staged('0.9.0')]);
  assert(d.run === null, 'staged versions equal to or older than the install are ignored (no downgrade)', d);
  d = decide(null, [staged('1.0.5')], '1.0.5');
  assert(d.run === null, 'after a full download of the same version the staged copy is not used', d);
  d = decide(null, [staged('1.0.4', OTHER_ELECTRON), staged('1.0.2')]);
  assertEqual(d.run.version, '1.0.2', 'a copy staged for another Electron is passed over');
  d = decide({ format: 1, boot: { version: '1.0.3', status: 'pending' }, failed: [] }, [staged('1.0.3'), staged('1.0.2')]);
  assert(d.run.version === '1.0.2' && d.rolledBack.join() === '1.0.3' && d.state.failed.length === 1 && d.state.failed[0].version === '1.0.3' &&
    d.state.boot.version === '1.0.2' && d.state.boot.status === 'pending' && d.changed,
  'a version still pending from the last start is rolled back; the next best one runs', d);
  d = decide({ format: 1, boot: { version: '1.0.3', status: 'pending' }, failed: [] }, [staged('1.0.3')]);
  assert(d.run === null && d.state.boot === null && d.state.failed[0].version === '1.0.3', 'with nothing else staged the roll-back goes to the bundled code', d);
  d = decide(d.state, [staged('1.0.3')]);
  assert(d.run === null && !d.changed, 'a failed version is never started again', d);
  d = decide({ format: 1, boot: null, failed: [{ version: '1.0.3', sha256: 'b'.repeat(64), reason: 'x', at: 1 }] }, [staged('1.0.3')]);
  assertEqual(d.run.version, '1.0.3', 'the same version published again with other contents gets its own chance');
  d = decide({ format: 9, boot: { version: '1.0.3', status: 'pending' } }, [staged('1.0.3')]);
  assertEqual(d.run.version, '1.0.3', 'a state file of an unknown format is not trusted');

  /* state and staged copies on disk */
  const dir = tempDir('nimbus-update-unit-');
  scratchDirs.push(dir);
  assertEqual(JSON.stringify(core.readState(dir)), JSON.stringify({ format: 1, boot: null, failed: [] }), 'no state file: a clean state');
  const state = core.readState(dir);
  core.addFailed(state, '1.0.1', sha, 'did not start');
  state.boot = { version: '1.0.2', status: 'pending' };
  core.writeState(dir, state);
  const back = core.readState(dir);
  assert(back.boot.version === '1.0.2' && core.hasFailed(back, '1.0.1', sha) && !core.hasFailed(back, '1.0.1', 'c'.repeat(64)) && !core.hasFailed(back, '1.0.2', sha),
    'state survives a write and a read', back);
  assertEqual(fs.readdirSync(core.paths(dir).root).join(), 'state.json', 'no temporary file is left behind');
  fs.writeFileSync(core.paths(dir).state, '{ not json');
  assertEqual(core.readState(dir).boot, null, 'a damaged state file reads as a clean state');

  const p = core.paths(dir);
  const put = (version, files) => {
    for (const name of Object.keys(files)) {
      const file = path.join(p.version(version), name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, files[name]);
    }
  };
  const marker = (version) => JSON.stringify({ format: 1, version, electron: ELECTRON, sha256: sha, size: 1, stagedAt: 1 });
  put('1.0.1', { 'staged.json': marker('1.0.1'), 'package.json': '{"version":"1.0.1"}', 'src/main/main.js': '' });
  put('1.0.2', { 'package.json': '{"version":"1.0.2"}', 'src/main/main.js': '' });                               // never finished: no staged.json
  put('1.0.3', { 'staged.json': marker('1.0.3'), 'package.json': '{"version":"1.0.4"}', 'src/main/main.js': '' }); // says another version
  put('1.0.4', { 'staged.json': marker('1.0.4'), 'package.json': '{"version":"1.0.4"}' });                         // nothing to start
  put('junk', { 'staged.json': marker('1.0.9'), 'package.json': '{"version":"1.0.9"}', 'src/main/main.js': '' });
  assertEqual(core.listStaged(dir).map((item) => item.version).join(), '1.0.1', 'only complete staged copies count');

  /* the release script */
  const outA = path.join(dir, 'a');
  const outB = path.join(dir, 'b');
  const first = buildRelease({ outDir: outA, electron: ELECTRON });
  const second = buildRelease({ outDir: outB, electron: ELECTRON });
  assertEqual(first.version, BUNDLED, 'the release has the version of package.json');
  assert(first.zip.equals(second.zip) && first.manifestText === second.manifestText, 'two builds of the same tree are identical');
  const written = fs.readFileSync(first.zipPath);
  const manifest = core.cleanManifest(JSON.parse(fs.readFileSync(first.manifestPath, 'utf8')));
  assert(manifest, 'the updater accepts the manifest the script writes');
  assertEqual(manifest.size, written.length, 'the manifest names the size of the package');
  assertEqual(manifest.sha256, crypto.createHash('sha256').update(written).digest('hex'), 'the manifest names the SHA-256 of the package');
  assertEqual(manifest.electron, ELECTRON, 'the manifest names the Electron version');
  assertEqual(manifest.notes, core.RELEASES_URL + '/tag/v' + BUNDLED, 'the manifest names the release page');
  const names = unzip.plan(written).files.map((file) => file.name);
  assert(names.every(core.isPayloadName), 'every packaged file is one an update may contain');
  assert(names.indexOf('package.json') !== -1 && names.indexOf('src/main/main.js') !== -1 && names.indexOf('src/main/loader.js') !== -1 &&
    names.indexOf('src/renderer/index.html') !== -1 && names.indexOf('src/main/guard/manifest.json') !== -1, 'the package holds package.json and src/', names.length);
  assert(!names.some((name) => /^(test|scripts|node_modules|dist)\//.test(name)), 'and nothing else');
  assertEqual(JSON.stringify(names), JSON.stringify(names.slice().sort()), 'entries are in a fixed order');
}

/* ------------------------------------------------------------ release server */

async function startUpdateServer() {
  const sockets = new Set();
  const state = {
    mode: 'none',          // none (404) | serve | drop | redirect-away | garbage
    manifestText: '',
    version: '',
    payloads: new Map(),   // file name -> Buffer
    slow: false,
    chunked: false,
    awayTo: '',
    requests: []
  };
  let releaseSlow = null;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const send = (code, type, body, headers) => {
      res.writeHead(code, Object.assign({ 'Content-Type': type, 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) }, headers || {}));
      res.end(body);
    };
    if (url.pathname.indexOf('/page/') === 0) {
      send(200, 'text/html; charset=utf-8', '<!doctype html><title>Kept ' + url.pathname.slice(6) + '</title><p>A page that should come back.</p>');
      return;
    }
    if (url.pathname === '/latest/download/nimbus-update.json') {
      state.requests.push({ kind: 'manifest', cookie: req.headers.cookie || '', agent: req.headers['user-agent'] || '' });
      if (state.mode === 'drop') {
        req.socket.destroy();
        return;
      }
      if (state.mode === 'none') {
        send(404, 'text/plain', 'Not Found');
        return;
      }
      // GitHub answers "latest" with a redirect to the release's own address.
      const to = state.mode === 'redirect-away' ? state.awayTo : '/download/v' + state.version + '/nimbus-update.json';
      res.writeHead(302, { Location: to, 'Content-Length': 0 });
      res.end();
      return;
    }
    const asset = /^\/download\/v([0-9.]+)\/([A-Za-z0-9._-]+)$/.exec(url.pathname);
    if (asset && asset[2] === 'nimbus-update.json' && asset[1] === state.version) {
      send(200, 'application/octet-stream', state.mode === 'garbage' ? '<html>not json</html>' : state.manifestText);
      return;
    }
    if (asset && state.payloads.has(asset[2])) {
      state.requests.push({ kind: 'payload', name: asset[2], cookie: req.headers.cookie || '' });
      const body = state.payloads.get(asset[2]);
      if (state.slow) {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': body.length });
        const half = Math.floor(body.length / 2);
        res.write(body.subarray(0, half));
        releaseSlow = () => {
          releaseSlow = null;
          res.end(body.subarray(half));
        };
        return;
      }
      if (state.chunked) {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        const third = Math.ceil(body.length / 3);
        res.write(body.subarray(0, third));
        res.write(body.subarray(third, 2 * third));
        res.end(body.subarray(2 * third));
        return;
      }
      send(200, 'application/octet-stream', body);
      return;
    }
    send(404, 'text/plain', 'Not Found');
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    base: 'http://127.0.0.1:' + server.address().port,
    state,
    count: (kind) => state.requests.filter((request) => request.kind === kind).length,
    /** Make `release` (from makeRelease) the latest release; `change` may alter the manifest or the bytes served. */
    publish(release, change) {
      const manifest = Object.assign({}, release.manifest, (change && change.manifest) || {});
      state.mode = 'serve';
      state.version = manifest.version;
      state.manifestText = JSON.stringify(manifest);
      state.payloads.set(release.manifest.payload, (change && change.bytes) || release.zip);
      state.slow = false;
      state.chunked = false;
    },
    releaseSlow() {
      if (releaseSlow) releaseSlow();
    },
    waitingSlow: () => !!releaseSlow,
    close() {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(() => resolve()));
    }
  };
}

/**
 * A real package of `version`: the working tree, with the version raised, a
 * marker in the main process and on the Settings page, and optionally a
 * main.js that cannot start ('throw': while it is loaded; 'exit': the
 * process dies before any window).
 */
function makeRelease(version, scratch, variant) {
  const tree = path.join(scratch, 'tree-' + version + (variant ? '-' + variant : ''));
  fs.mkdirSync(tree, { recursive: true });
  fs.cpSync(path.join(ROOT, 'src'), path.join(tree, 'src'), { recursive: true });
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  pkg.version = version;
  fs.writeFileSync(path.join(tree, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
  const mainFile = path.join(tree, 'src', 'main', 'main.js');
  let main = fs.readFileSync(mainFile, 'utf8');
  if (variant === 'throw') main = 'throw new Error("this update is broken on purpose");\n' + main;
  else if (variant === 'exit') main = 'setImmediate(() => process.exit(7));\n' + main;
  else main += '\nglobal.__nimbusPayloadMarker = ' + JSON.stringify('main ' + version) + ';\n';
  fs.writeFileSync(mainFile, main);
  const page = path.join(tree, 'src', 'pages', 'settings', 'index.html');
  const html = fs.readFileSync(page, 'utf8');
  assert(html.indexOf(TAGLINE) !== -1, 'the Settings page has the line the test marks');
  fs.writeFileSync(page, html.replace(TAGLINE, TAGLINE + ' (page ' + version + ')'));
  const release = buildRelease({ root: tree, outDir: path.join(tree, 'out'), electron: ELECTRON, write: false });
  fs.rmSync(tree, { recursive: true, force: true });
  return release;
}

/** A manifest for arbitrary bytes, as if they were release `version`. */
function manifestFor(version, bytes) {
  return {
    format: 1,
    version,
    electron: ELECTRON,
    loaderApi: 1,
    payload: core.payloadName(version),
    size: bytes.length,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    notes: core.RELEASES_URL + '/tag/v' + version
  };
}

/** Start the app without the test harness and wait for it to exit by itself. */
function bootUntilExit(userDataDir, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(require(path.join(ROOT, 'node_modules', 'electron')), [ROOT, '--no-sandbox', '--user-data-dir=' + userDataDir], {
      env: Object.assign({}, process.env, env),
      stdio: ['ignore', 'ignore', 'pipe']
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('the app did not exit by itself within 30 s'));
    }, 30000);
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stderr });
    });
  });
}

/* ------------------------------------------------------------------ the run */

async function run(options) {
  const { step, launch, makeDriver, problems, scratchDirs } = options;
  const server = await startUpdateServer();
  const scratch = tempDir('nimbus-e2e-update-work-');
  const dataA = tempDir('nimbus-e2e-update-a-');
  const dataB = tempDir('nimbus-e2e-update-b-');
  scratchDirs.push(scratch, dataA, dataB);
  const seen = [];
  const FAR = String(60 * 60 * 1000);
  const envFor = (delay) => ({ NIMBUS_TEST_UPDATE_URL: server.base, NIMBUS_TEST_UPDATE_DELAY_MS: delay || FAR, NIMBUS_TEST_UPDATE_NO_RELAUNCH: '1' });
  const paths = (dir) => core.paths(dir);
  const listDir = (dir) => {
    try {
      return fs.readdirSync(dir).sort();
    } catch (err) {
      return [];
    }
  };

  let session = null;
  let d = null;
  let page = null;

  async function start(userDataDir, delay) {
    session = await launch({ userDataDir, problems: seen, env: envFor(delay) });
    d = makeDriver(session.app, session.ui);
    page = null;
    return session;
  }
  async function stop() {
    if (!session) return;
    const current = session;
    session = null;
    await current.close();
  }
  async function openSettings() {
    page = await d.go('nimbus://settings/#about');
    await waitFor(() => page.evaluate(() => !document.getElementById('updates').hidden), 'the Updates card to appear');
    return page;
  }
  const status = () => page.evaluate(() => window.nimbusPage.updates.status());
  const shownText = () => page.evaluate(() => document.getElementById('update-status-text').textContent);
  const shown = () => page.evaluate(() => ({
    text: document.getElementById('update-status-text').textContent,
    note: document.getElementById('update-note').hidden ? '' : document.getElementById('update-note').textContent,
    button: document.getElementById('update-action').textContent,
    primary: document.getElementById('update-action').classList.contains('btn-primary'),
    disabled: document.getElementById('update-action').disabled,
    link: document.getElementById('update-link').hidden ? '' : document.getElementById('update-link').textContent,
    progress: !document.getElementById('update-progress').hidden,
    auto: document.getElementById('update-auto').getAttribute('aria-checked'),
    version: document.getElementById('about-version').textContent
  }));
  const idle = (value) => value.state !== 'checking' && value.state !== 'downloading';

  /** Press the button, wait until the check it starts has ended and the page shows the result. */
  async function check(wantedState) {
    const before = server.count('manifest');
    await page.locator('#update-action').click();
    await waitFor(() => server.count('manifest') > before, 'the manifest to be asked for');
    const result = await waitFor(async () => {
      const value = await status();
      return idle(value) ? value : null;
    }, 'the check to end', { timeout: 20000 });
    assertEqual(result.state, wantedState, 'state after the check (' + JSON.stringify(result.error) + ')');
    await waitFor(async () => !(await shown()).disabled || wantedState === 'off', 'the page to show the result');
    return result;
  }
  async function shot(name) {
    if (!SHOTS) return;
    fs.mkdirSync(SHOTS, { recursive: true });
    await page.locator('#about').screenshot({ path: path.join(SHOTS, name + '.png') });
  }
  /** Ask for the restart through `press`, wait for the app to quit. */
  async function restartVia(press) {
    const child = session.app.process();
    await press().catch(() => {});
    await waitFor(() => child.exitCode !== null || child.signalCode !== null, 'the app to quit for the update', { timeout: 20000 });
    assertEqual(child.exitCode, 0, 'exit code of the restart');
    // The app is gone: there is nothing left for the harness to close.
    session = null;
    await sleep(200);
  }
  const running = () => session.app.evaluate(({ app }) => ({
    version: app.getVersion(),
    marker: global.__nimbusPayloadMarker || '',
    boot: { version: global.__nimbusBoot.version, staged: global.__nimbusBoot.staged, dir: global.__nimbusBoot.dir, bundledVersion: global.__nimbusBoot.bundledVersion }
  }));

  const next = makeRelease(V1, scratch);     // the release right after the bundled version
  const second = makeRelease(V2, scratch);   // and the one after that

  /* ---- the bundled version, nothing published -------------------------- */

  await start(dataA);

  await step('update: Settings shows the running version and an idle updater; nothing was asked of the server by itself', async () => {
    await openSettings();
    const ui = await shown();
    assertEqual(ui.version, 'Version ' + BUNDLED, 'the version shown');
    assertEqual(ui.text, 'Not checked yet.', 'status line');
    assertEqual(ui.button, 'Check for updates', 'button');
    assert(!ui.primary && !ui.disabled && !ui.progress && ui.auto === 'true', 'idle controls; "Check automatically" is on by default', ui);
    const info = await running();
    assert(info.version === BUNDLED && !info.boot.staged && info.marker === '', 'the bundled code is running', info);
    assertEqual(server.state.requests.length, 0, 'requests before anyone asked');
    assertEqual(await session.ui.evaluate(() => document.getElementById('btn-menu').hasAttribute('data-update')), false, 'no indicator on the menu button');
  });

  await step('update: no release published (404) and an unreachable server are calm failures; nothing is logged', async () => {
    const errorsBefore = seen.length;
    let result = await check('failed');
    assertEqual(result.error.code, 'not-found', 'error code for 404');
    let ui = await shown();
    assertEqual(ui.text, 'No update information has been published yet.', '404 message');
    assertEqual(ui.button, 'Try again', 'the button offers another try');
    server.state.mode = 'drop';
    result = await check('failed');
    assertEqual(result.error.code, 'offline', 'error code when the connection fails');
    ui = await shown();
    assertEqual(ui.text, 'Couldn\u2019t reach the update server. Check your connection and try again.', 'offline message');
    server.state.mode = 'garbage';
    server.state.version = V1;
    result = await check('failed');
    assertEqual(result.error.code, 'bad-manifest', 'error code for a manifest that is not JSON');
    await session.drainMainErrors();
    assertEqual(seen.length, errorsBefore, 'errors logged by failed checks: ' + JSON.stringify(seen.slice(errorsBefore)));
    const first = server.state.requests[0];
    assert(first.cookie === '' && !/electron|nimbus/i.test(first.agent) && /Chrome\//.test(first.agent), 'the request carries no cookie and no app name', first);
    assertEqual(listDir(paths(dataA).versions).length, 0, 'nothing staged');
  });

  await step('update: an equal or older version is ignored (no downgrade), and its package is never fetched', async () => {
    const same = makeRelease(BUNDLED, scratch);
    server.publish(same);
    let result = await check('up-to-date');
    assert((await shownText()).indexOf('Nimbus is up to date. Last checked today at ') === 0, 'up-to-date line', await shownText());
    assert(result.lastCheck > Date.now() - 60000, 'the time of the check is kept', result.lastCheck);
    if (OLDER) {
      server.publish(makeRelease(OLDER, scratch));
      result = await check('up-to-date');
    }
    assertEqual(server.count('payload'), 0, 'package requests');
    assertEqual(listDir(paths(dataA).versions).length, 0, 'nothing staged');
    assertEqual(core.readJson(paths(dataA).prefs).lastCheck, result.lastCheck, 'the time of the check is on disk');
  });

  await step('update: a version built for another Electron (or a newer loader) is not staged; Settings says a full download is needed and links to the release', async () => {
    server.publish(next, { manifest: { electron: OTHER_ELECTRON } });
    let result = await check('full-download');
    let ui = await shown();
    assertEqual(ui.text, 'Version ' + V1 + ' is available, but it needs a new copy of Nimbus and can\u2019t be installed from here.', 'full-download line');
    assertEqual(ui.link, 'Open the download page', 'link');
    assertEqual(result.releaseUrl, core.RELEASES_URL + '/tag/v' + V1, 'where the link goes');
    assertEqual(ui.button, 'Check for updates', 'button');
    server.publish(next, { manifest: { loaderApi: 2 } });
    result = await check('full-download');
    assertEqual((await shown()).link, 'Open the download page', 'the same for a newer loader');
    assertEqual(server.count('payload'), 0, 'package requests so far');
    assertEqual(listDir(paths(dataA).versions).length, 0, 'nothing staged');
  });

  await step('update: a package with the wrong SHA-256 is rejected and discarded', async () => {
    const tampered = Buffer.from(next.zip);
    tampered[tampered.length - 40] ^= 0xff;
    server.publish(next, { bytes: tampered });
    const result = await check('failed');
    assertEqual(result.error.code, 'checksum', 'error code');
    assertEqual((await shown()).text, 'The downloaded update didn\u2019t match its checksum, so it was discarded.', 'message');
    assertEqual(server.count('payload'), 1, 'the package was fetched once');
    assertEqual(listDir(paths(dataA).versions).length, 0, 'nothing staged');
    assertEqual(listDir(paths(dataA).tmp).length, 0, 'nothing left in tmp');
    // right size and checksum for the manifest, but cut short on the way
    server.publish(next, { bytes: next.zip.subarray(0, next.zip.length - 100) });
    assertEqual((await check('failed')).error.code, 'checksum', 'a package shorter than announced');
  });

  await step('update: an oversized package is rejected — by the size the manifest declares, and by the bytes actually sent', async () => {
    const before = server.count('payload');
    server.publish(next, { manifest: { size: 41 * 1024 * 1024 } });
    let result = await check('failed');
    assertEqual(result.error.code, 'too-large', 'declared size over the limit');
    assertEqual(server.count('payload'), before, 'a package declared too large is not even requested');
    assertEqual((await shown()).text, 'The update is larger than Nimbus accepts.', 'message');
    const padded = Buffer.concat([next.zip, Buffer.alloc(5000, 1)]);
    server.publish(next, { bytes: padded });
    result = await check('failed');
    assertEqual(result.error.code, 'too-large', 'more bytes announced than the manifest allows');
    server.publish(next, { bytes: padded });
    server.state.chunked = true;
    result = await check('failed');
    assertEqual(result.error.code, 'too-large', 'more bytes sent than the manifest allows, without announcing them');
    assertEqual(listDir(paths(dataA).versions).length, 0, 'nothing staged');
  });

  await step('update: archives with unsafe paths, links or files outside src/ are rejected and write nothing', async () => {
    const pkgOf = (version) => JSON.stringify({ name: 'nimbus-browser', version, main: 'src/main/loader.js' });
    const pkg = pkgOf(V1);
    const base = [{ name: 'package.json', data: pkg }, { name: 'src/main/main.js', data: 'require("fs").writeFileSync("/tmp/nimbus-should-never-run", "x");' }];
    const cases = {
      'a path that climbs out': [{ name: '../escape.js', data: 'x' }],
      'a path that climbs out through src/': [{ name: 'src/../../escape.js', data: 'x' }],
      'an absolute path': [{ name: '/escape.js', data: 'x' }],
      'a symbolic link': [{ name: 'src/link', data: '/etc/passwd', mode: 0o120777 }],
      'a file outside src/': [{ name: 'escape.js', data: 'x' }],
      'a Windows device name': [{ name: 'src/main/con.js', data: 'x' }],
      'an entry that inflates past its declared size': [{ name: 'src/big.js', data: Buffer.alloc(4096, 97), declaredSize: 10 }]
    };
    for (const label of Object.keys(cases)) {
      const bytes = makeZip(base.concat(cases[label]));
      server.publish({ manifest: manifestFor(V1, bytes), zip: bytes });
      const result = await check('failed');
      assertEqual(result.error.code, 'bad-package', 'error code for ' + label);
    }
    assertEqual((await shown()).text, 'The downloaded update wasn\u2019t a valid Nimbus package, so it was discarded.', 'message');
    const incomplete = makeZip([{ name: 'package.json', data: pkg }]);
    server.publish({ manifest: manifestFor(V1, incomplete), zip: incomplete });
    assertEqual((await check('failed')).error.code, 'bad-package', 'a package without main.js');
    const wrongVersion = makeZip([{ name: 'package.json', data: pkgOf(V7) }, base[1]]);
    server.publish({ manifest: manifestFor(V1, wrongVersion), zip: wrongVersion });
    assertEqual((await check('failed')).error.code, 'bad-package', 'a package whose package.json names another version');
    const p = paths(dataA);
    assertEqual(listDir(p.versions).length, 0, 'nothing staged');
    assertEqual(listDir(p.tmp).length, 0, 'nothing left in tmp');
    for (const stray of [path.join(p.root, 'escape.js'), path.join(dataA, 'escape.js'), path.join(p.tmp, 'escape.js'), path.join(path.dirname(dataA), 'escape.js')]) {
      assert(!fs.existsSync(stray), 'nothing escaped to ' + stray);
    }
  });

  await step('update: a redirect to another address is not followed', async () => {
    const before = server.state.requests.length;
    server.state.mode = 'redirect-away';
    server.state.awayTo = 'http://localhost:' + server.base.split(':').pop() + '/download/v' + V1 + '/nimbus-update.json';
    const result = await check('failed');
    assertEqual(result.error.code, 'server', 'error code');
    assertEqual(server.state.requests.length, before + 1, 'only the first request was made');
  });

  await step('update: a newer version is downloaded with progress, verified and staged; Settings and the menu offer the restart, in private windows too', async () => {
    // a tab that should come back after the restart
    const kept = server.base + '/page/keep';
    await d.go(kept);
    await session.ui.evaluate(() => window.NB.tabs.openInternal('nimbus://settings/#about'));
    page = await d.waitForActive(/^nimbus:\/\/settings\//);
    await waitFor(() => page.evaluate(() => !document.getElementById('updates').hidden), 'the Updates card');

    server.publish(next);
    server.state.slow = true;
    const payloadsBefore = server.count('payload');
    await page.locator('#update-action').click();
    const during = await waitFor(async () => {
      const value = await status();
      return value.state === 'downloading' && value.progress && value.progress.received > 0 && server.waitingSlow() ? value : null;
    }, 'the download to be under way');
    assertEqual(during.progress.total, next.zip.length, 'the total is the size the manifest names');
    assert(during.progress.received < during.progress.total, 'part of the package has arrived', during.progress);
    const downloadingLine = new RegExp('^Downloading version ' + literal(V1) + '… [1-9]\\d?%$');
    const mid = await waitFor(async () => {
      const value = await shown();
      return downloadingLine.test(value.text) ? value : null;
    }, 'the page to show the download');
    assert(mid.progress && mid.disabled, 'a progress bar is shown and the button is off while downloading', mid);
    assertEqual(await page.evaluate(() => document.getElementById('update-progress').getAttribute('aria-valuenow')), /(\d+)%/.exec(mid.text)[1], 'the bar has the same value as the text');
    await shot('1-downloading');
    assertEqual(listDir(paths(dataA).versions).length, 0, 'nothing is staged before the package is complete and verified');
    server.releaseSlow();

    const result = await waitFor(async () => {
      const value = await status();
      return value.state === 'ready' ? value : null;
    }, 'the update to be ready', { timeout: 20000 });
    assertEqual(result.version, V1, 'the version that is ready');
    assertEqual(server.count('payload'), payloadsBefore + 1, 'the package was fetched once');
    const ui = await waitFor(async () => {
      const value = await shown();
      return value.button === 'Restart to update' ? value : null;
    }, 'the restart button');
    assert(ui.primary && !ui.disabled && !ui.progress, 'the restart is the primary action', ui);
    assertEqual(ui.text, 'Version ' + V1 + ' is ready. Restart Nimbus to finish updating; your tabs will come back.', 'ready line');
    assertEqual(ui.link, 'What\u2019s new in ' + V1, 'link to the release');
    assertEqual(ui.version, 'Version ' + BUNDLED, 'the running version has not changed');
    await shot('2-ready');

    // on disk: a complete copy, and nothing else
    const p = paths(dataA);
    assertEqual(listDir(p.versions).join(), V1, 'staged versions');
    assertEqual(listDir(p.tmp).length, 0, 'tmp is empty again');
    const staged = core.readStaged(dataA, V1);
    assert(staged && staged.sha256 === next.manifest.sha256 && staged.electron === ELECTRON, 'the staged copy is complete and names its checksum', staged);
    assertEqual(fs.readFileSync(path.join(p.version(V1), 'src', 'main', 'unzip.js'), 'utf8'), fs.readFileSync(path.join(ROOT, 'src', 'main', 'unzip.js'), 'utf8'), 'a staged file has the packaged contents');
    assertEqual(core.readState(dataA).boot, null, 'nothing is marked for start-up until the loader picks it');
    const info = await running();
    assert(info.version === BUNDLED && !info.boot.staged, 'the running code is still the bundled one', info);

    // the browser UI: a dot on the menu button and a row in the menu
    const chrome = session.ui;
    await waitFor(() => chrome.evaluate(() => document.getElementById('btn-menu').getAttribute('data-update') === 'ready'), 'the indicator on the menu button');
    assertEqual(await chrome.evaluate(() => getComputedStyle(document.getElementById('btn-menu'), '::after').width), '6px', 'the indicator is drawn');
    await chrome.locator('#btn-menu').click();
    await waitFor(() => d.popoverOpen('app-menu'), 'the app menu');
    const rows = await chrome.evaluate(() => Array.from(document.querySelectorAll('.menu-app .menu-row')).map((row) => row.textContent));
    assertEqual(rows[0], 'Restart to update' + V1, 'the first row of the menu');
    await d.key('Escape');
    await waitFor(async () => !(await d.popoverOpen('app-menu')), 'the menu to close');

    // a second check finds the same version: nothing is fetched again
    await page.evaluate(() => window.nimbusPage.updates.check());
    assertEqual((await status()).state, 'ready', 'still ready after another check');
    assertEqual(server.count('payload'), payloadsBefore + 1, 'no second download');

    // a private window shows the same state and asks the server nothing
    const manifests = server.count('manifest');
    const privateWindow = await d.openPrivateWindow();
    await waitFor(() => privateWindow.evaluate(() => document.getElementById('btn-menu').getAttribute('data-update') === 'ready'), 'the indicator in the private window');
    await sleep(300);
    assertEqual(server.count('manifest'), manifests, 'opening a private window starts no check');
    await privateWindow.evaluate(() => window.nimbus.win.close());
    await waitFor(() => d.uiPages().length === 1, 'the private window to close');
    await sleep(700); // the session file is written a moment after the last tab change
  });

  await step('update: "Restart to update" quits; the next start runs the new code from the data folder, marks it good and brings the tabs back', async () => {
    await restartVia(() => page.locator('#update-action').click());
    assertEqual(core.readState(dataA).boot, null, 'quitting marks nothing');

    await start(dataA, '400');
    const info = await running();
    assertEqual(info.version, V1, 'app.getVersion() after the restart');
    assertEqual(info.marker, 'main ' + V1, 'the main process runs the staged main.js');
    assert(info.boot.staged && info.boot.bundledVersion === BUNDLED && path.resolve(info.boot.dir) === path.resolve(paths(dataA).version(V1)), 'the loader chose the staged copy', info.boot);
    const uiPath = decodeURIComponent(new URL(session.ui.url()).pathname);
    assert(uiPath.indexOf(path.join(paths(dataA).version(V1), 'src', 'renderer', 'index.html')) !== -1, 'the browser UI is loaded from the staged copy', uiPath);
    const state = await waitFor(() => {
      const value = core.readState(dataA);
      return value.boot && value.boot.status === 'good' ? value : null;
    }, 'the version to be marked good once a window has loaded');
    assertEqual(state.boot.version, V1, 'the version marked good');

    // tabs came back although "On startup" is "Open the new tab page"
    assertEqual((await d.settings()).startup, 'newtab', 'the start-up setting');
    const tabs = await waitFor(async () => {
      const list = await d.tabs();
      return list.length === 2 ? list : null;
    }, 'both tabs to come back');
    assert(tabs.some((tab) => tab.url === server.base + '/page/keep') && tabs.some((tab) => /^nimbus:\/\/settings\//.test(tab.url)), 'the tabs of before the restart', tabs.map((tab) => tab.url));

    // pages, preloads and the request guard all come from the staged copy
    await openSettings();
    const ui = await shown();
    assertEqual(ui.version, 'Version ' + V1, 'Settings shows the new version');
    assertEqual(await page.evaluate(() => document.querySelector('.about-tagline').textContent), TAGLINE + ' (page ' + V1 + ')', 'nimbus:// pages are served from the staged copy');
    assertEqual(ui.button, 'Check for updates', 'nothing is waiting any more');
    assertEqual(await session.ui.evaluate(() => document.getElementById('btn-menu').hasAttribute('data-update')), false, 'no indicator');
    const web = await d.go(server.base + '/page/after');
    assertEqual(await web.title(), 'Kept after', 'browsing works on the updated code');
  });

  await step('update: automatic checks — at most once a day, a little after start-up, and not at all when switched off', async () => {
    // This start (delay 400 ms) is minutes after the last check: no request.
    const before = server.count('manifest');
    await sleep(1500);
    assertEqual(server.count('manifest'), before, 'a start within a day of the last check asks nothing');
    await stop();

    // The last check was 25 hours ago: the next start checks by itself, and downloads what it finds.
    server.publish(second);
    const prefsFile = paths(dataA).prefs;
    const prefs = core.readJson(prefsFile);
    assert(prefs.auto === true && prefs.lastCheck > 0 && prefs.restoreOnce === false, 'the updater\u2019s settings on disk', prefs);
    fs.writeFileSync(prefsFile, JSON.stringify(Object.assign({}, prefs, { lastCheck: Date.now() - 25 * 60 * 60 * 1000 })));
    await start(dataA, '400');
    await waitFor(() => server.count('manifest') === before + 1, 'the automatic check');
    await waitFor(() => session.ui.evaluate(() => document.getElementById('btn-menu').getAttribute('data-update') === 'ready'), 'the update found automatically to be ready', { timeout: 20000 });
    assertEqual(listDir(paths(dataA).versions).join(), dirNames(V1, V2), 'the running version and the new one');
    assert((await running()).version === V1, 'nothing restarted by itself');
    assertEqual((await d.tabs()).length, 1, 'tabs are not brought back by an ordinary start');
    await sleep(1200);
    assertEqual(server.count('manifest'), before + 1, 'one automatic check, not more');

    // Switch it off in Settings; it is the application's setting, on disk.
    await openSettings();
    assertEqual((await shown()).button, 'Restart to update', 'Settings offers the restart for the version found automatically');
    await page.locator('#update-auto').click();
    await waitFor(async () => (await shown()).auto === 'false', 'the switch to turn off');
    assertEqual(core.readJson(prefsFile).auto, false, '"Check automatically" on disk');
  });

  await step('update: restarting from the app menu runs the next version; older staged versions are removed, the running one is kept', async () => {
    const chrome = session.ui;
    await chrome.locator('#btn-menu').click();
    await waitFor(() => d.popoverOpen('app-menu'), 'the app menu');
    await restartVia(() => chrome.locator('.menu-app .menu-row', { hasText: 'Restart to update' }).click());

    // automatic checks are off and the last one is made to look old: still no request
    const prefsFile = paths(dataA).prefs;
    fs.writeFileSync(prefsFile, JSON.stringify(Object.assign({}, core.readJson(prefsFile), { lastCheck: Date.now() - 49 * 60 * 60 * 1000 })));
    const before = server.count('manifest');
    await start(dataA, '300');
    const info = await running();
    assert(info.version === V2 && info.marker === 'main ' + V2 && info.boot.staged, 'version ' + V2 + ' is running', info);
    await waitFor(() => listDir(paths(dataA).versions).join() === V2, 'the older staged version to be removed', { timeout: 15000 });
    await waitFor(() => {
      const state = core.readState(dataA);
      return state.boot && state.boot.version === V2 && state.boot.status === 'good';
    }, V2 + ' to be marked good');
    await sleep(1000);
    assertEqual(server.count('manifest'), before, 'no automatic check while "Check automatically" is off');
    await openSettings();
    const ui = await shown();
    assert(ui.version === 'Version ' + V2 && ui.auto === 'false', 'Settings after the second update', ui);
    // a manual check still works, and the running version is the latest
    await check('up-to-date');
    await stop();
  });

  /* ---- roll-back, in a data folder of its own -------------------------- */

  await step('update: a version that throws while it starts is rolled back — Nimbus runs the bundled code again and Settings says so', async () => {
    const broken = makeRelease(V5, scratch, 'throw');
    server.publish(broken);
    await start(dataB);
    await openSettings();
    await check('ready');
    await restartVia(() => page.locator('#update-action').click());
    assertEqual(listDir(paths(dataB).versions).join(), V5, 'the broken version is staged');

    // The start that meets the broken version (without the harness: it ends by itself).
    const boot = await bootUntilExit(dataB, envFor());
    // What Nimbus itself wrote; Chromium's own lines (no D-Bus here, and the like) are not its reason.
    const said = boot.stderr.split('\n').filter((line) => line.indexOf('[nimbus]') !== -1).join('\n');
    assertEqual(boot.code, 1, 'exit code of the start that could not load the update (' + (said || boot.stderr.split('\n')[0]) + ')');
    assert(said.indexOf('update ' + V5 + ' could not be loaded; going back to ' + BUNDLED + ':') !== -1, 'the reason is on stderr', said || boot.stderr.slice(0, 300));
    let state = core.readState(dataB);
    assert(state.boot === null && state.failed.length === 1 && state.failed[0].version === V5 && /broken on purpose/.test(state.failed[0].reason), 'the version is on the failed list', state);

    await start(dataB, '300');
    const info = await running();
    assert(info.version === BUNDLED && !info.boot.staged && info.marker === '', 'the bundled code runs again', info);
    await waitFor(() => listDir(paths(dataB).versions).length === 0, 'the broken copy to be removed', { timeout: 15000 });
    await openSettings();
    let ui = await shown();
    assertEqual(ui.version, 'Version ' + BUNDLED, 'the version shown');
    assertEqual(ui.note, 'Version ' + V5 + ' didn\u2019t start properly, so Nimbus went back to ' + BUNDLED + '.', 'Settings reports the roll-back');

    // the same build is not fetched or staged again
    const payloads = server.count('payload');
    await check('bad-update');
    ui = await shown();
    assertEqual(ui.text, 'Version ' + V5 + ' didn\u2019t start properly on this computer, so Nimbus keeps using ' + BUNDLED + '. It will try again with the next version.', 'bad-update line');
    assertEqual(ui.link, 'Open the download page', 'link');
    assertEqual(server.count('payload'), payloads, 'the failed build is not downloaded again');
    assertEqual(listDir(paths(dataB).versions).length, 0, 'nothing staged');
    state = core.readState(dataB);
    assertEqual(state.failed.length, 1, 'still one failed version');
  });

  await step('update: a version that dies before any window loads stays "pending" and is rolled back at the next start; a fixed version then installs', async () => {
    const dying = makeRelease(V6, scratch, 'exit');
    server.publish(dying);
    await check('ready');
    await restartVia(() => page.locator('#update-action').click());

    const boot = await bootUntilExit(dataB, envFor());
    assertEqual(boot.code, 7, 'the broken start ended the way the package makes it end');
    let state = core.readState(dataB);
    assert(state.boot && state.boot.version === V6 && state.boot.status === 'pending', 'it was marked pending and never became good', state);

    await start(dataB);
    let info = await running();
    assert(info.version === BUNDLED && !info.boot.staged, 'the next start runs the bundled code', info);
    state = core.readState(dataB);
    assert(state.boot === null && state.failed.some((item) => item.version === V6 && item.reason === 'did not finish starting'), 'the pending version is on the failed list', state);
    await openSettings();
    assertEqual((await shown()).note, 'Version ' + V6 + ' didn\u2019t start properly, so Nimbus went back to ' + BUNDLED + '.', 'Settings reports the newest roll-back');
    if (SHOTS) {
      await page.evaluate(() => window.nimbusPage.settings.set({ theme: 'dark' }));
      await sleep(500);
      await shot('3-rolled-back-dark');
      await page.evaluate(() => window.nimbusPage.settings.set({ theme: 'system' }));
    }

    // a later, working release is taken as usual
    const fixed = makeRelease(V7, scratch);
    server.publish(fixed);
    await check('ready');
    await restartVia(() => page.locator('#update-action').click());
    await start(dataB, '300');
    info = await running();
    assert(info.version === V7 && info.marker === 'main ' + V7, 'the fixed version runs', info);
    await waitFor(() => listDir(paths(dataB).versions).join() === V7, 'only the running version to remain', { timeout: 15000 });
    await openSettings();
    assertEqual((await shown()).note, '', 'no roll-back notice once a newer version runs');
    await stop();
  });

  await stop();
  await server.close();
  for (const problem of seen) problems.push(problem);
}

module.exports = { unitChecks, run };
