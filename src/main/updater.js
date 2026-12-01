'use strict';

/**
 * Self-update of the application code (not of Electron).
 *
 * Where from: the releases of one fixed GitHub repository, over HTTPS,
 * without credentials, in a session of its own that has no cookies and
 * nothing of any profile:
 *
 *   <releases>/latest/download/nimbus-update.json      the manifest
 *   <releases>/download/v<version>/nimbus-app-<version>.zip   the code
 *
 * What is trusted: the HTTPS connection to GitHub, and through it the
 * manifest; the code must have the size and SHA-256 the manifest names.
 * There is NO signature: whoever can publish a release in that repository
 * can change what Nimbus runs.
 *
 * What is refused: a version that is not newer than the running one, an
 * update built for another Electron or a newer loader (the user is told a
 * full download is needed), a package over the size limits, a package with
 * a wrong checksum, an archive unzip.js refuses or one with files outside
 * package.json and src/, and a build that already failed to start here.
 *
 * Applying: the verified package is unpacked under
 * <userData>/app-updates/tmp/, completed with staged.json and renamed to
 * versions/<version>/. The loader (loader.js) starts it the next time
 * Nimbus starts; nothing here replaces running code or restarts by itself.
 *
 * The state is the application's, not a profile's.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { app, net, session } = require('electron');
const core = require('./update-core');
const unzip = require('./unzip');

const { RELEASES_URL, MANIFEST_NAME } = core;
// Hosts a download may be served or redirected from (measured: github.com
// answers with a redirect to release-assets.githubusercontent.com).
const HOST_RE = /^(github\.com|[a-z0-9-]+\.githubusercontent\.com)$/;
const TEST_BASE_RE = /^http:\/\/127\.0\.0\.1:\d{1,5}$/;

const MB = 1024 * 1024;
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_PAYLOAD_BYTES = 40 * MB;
const UNZIP_LIMITS = Object.freeze({ archiveBytes: MAX_PAYLOAD_BYTES, entries: 4000, fileBytes: 20 * MB, totalBytes: 120 * MB });
const MAX_REDIRECTS = 5;
const IDLE_TIMEOUT_MS = 30 * 1000;

const HOUR = 60 * 60 * 1000;
const AUTO_INTERVAL_MS = 24 * HOUR;
const RETRY_INTERVAL_MS = HOUR;
const STARTUP_DELAY_MS = 20 * 1000;
const PROGRESS_INTERVAL_MS = 120;

const MESSAGES = {
  'offline': 'Couldn’t reach the update server. Check your connection and try again.',
  'not-found': 'No update information has been published yet.',
  'server': 'The update server didn’t answer properly. Try again later.',
  'bad-manifest': 'The update information couldn’t be read.',
  'too-large': 'The update is larger than Nimbus accepts.',
  'checksum': 'The downloaded update didn’t match its checksum, so it was discarded.',
  'bad-package': 'The downloaded update wasn’t a valid Nimbus package, so it was discarded.',
  'disk': 'The update couldn’t be saved to the Nimbus data folder.'
};

function fail(code, detail) {
  const err = new Error(code + (detail ? ': ' + detail : ''));
  err.code = code;
  return err;
}

function create(ctx) {
  const boot = global.__nimbusBoot && typeof global.__nimbusBoot === 'object' ? global.__nimbusBoot : null;
  const testEnv = (name) => (app.isPackaged ? '' : String(process.env[name] || ''));
  const testBase = testEnv('NIMBUS_TEST_UPDATE_URL');
  // Run from source there are no updates, except against a test server on
  // this machine; a packaged build never reads the variable.
  const base = app.isPackaged ? RELEASES_URL : (TEST_BASE_RE.test(testBase) ? testBase : '');
  const enabled = !!(boot && boot.enabled && boot.api >= 1 && boot.userData && base);
  const userData = enabled ? boot.userData : '';
  const p = enabled ? core.paths(userData) : null;
  const currentVersion = boot ? boot.version : app.getVersion();

  let prefs = { auto: true, lastCheck: 0, restoreOnce: false };
  let restoreOnce = false;
  if (enabled) {
    const raw = core.readJson(p.prefs);
    if (raw && typeof raw === 'object') {
      prefs.auto = raw.auto !== false;
      prefs.lastCheck = Number.isFinite(raw.lastCheck) && raw.lastCheck > 0 ? raw.lastCheck : 0;
      restoreOnce = raw.restoreOnce === true;
    }
    if (restoreOnce) savePrefs();
  }

  function savePrefs() {
    if (!enabled) return;
    try {
      core.writeJson(p.prefs, prefs);
    } catch (err) {
      // The setting lasts for this run only.
    }
  }

  /* ---- state shown in Settings and the app menu ------------------------ */

  // phase: idle | checking | downloading | up-to-date | failed | full-download | bad-update
  let phase = 'idle';
  let available = '';          // the version a check found
  let notes = '';              // its release page, when the manifest names one
  let progress = null;         // { received, total }
  let error = null;            // { code, message }
  let ready = '';              // a version staged and waiting for a restart
  let inFlight = null;
  let lastAttempt = 0;
  let lastBroadcast = 0;
  let broadcastTimer = null;

  // The newest version that did not start here, while Nimbus still runs
  // something older. Only the loader adds to that list, before this code runs.
  const rolledBack = (() => {
    if (!enabled) return null;
    const failed = core.readState(userData).failed.filter((item) => core.isNewer(item.version, currentVersion));
    if (!failed.length) return null;
    failed.sort((a, b) => core.compareVersions(b.version, a.version));
    return { version: failed[0].version };
  })();

  function releaseUrl(version) {
    return version ? RELEASES_URL + '/tag/v' + version : RELEASES_URL + '/latest';
  }

  function status() {
    const busy = phase === 'checking' || phase === 'downloading';
    const state = !enabled ? 'off' : (ready && !busy ? 'ready' : phase);
    return {
      state,
      enabled,
      currentVersion,
      bundledVersion: boot ? boot.bundledVersion : currentVersion,
      updated: !!(boot && boot.staged),
      version: state === 'ready' ? ready : available,
      progress: state === 'downloading' && progress ? { received: progress.received, total: progress.total } : null,
      error: state === 'failed' ? error : null,
      auto: enabled && prefs.auto,
      lastCheck: prefs.lastCheck,
      releaseUrl: notes && state !== 'ready' ? notes : releaseUrl(state === 'ready' ? ready : available),
      rolledBack
    };
  }

  function announce(now) {
    if (!ctx.broadcast) return;
    const send = () => {
      broadcastTimer = null;
      lastBroadcast = Date.now();
      ctx.broadcast('nimbus:updates:changed', status());
    };
    if (now) {
      if (broadcastTimer) clearTimeout(broadcastTimer);
      send();
    } else if (!broadcastTimer) {
      broadcastTimer = setTimeout(send, Math.max(0, PROGRESS_INTERVAL_MS - (Date.now() - lastBroadcast)));
    }
  }

  function setPhase(next, extra) {
    phase = next;
    progress = null;
    error = null;
    if (extra) {
      if (extra.available !== undefined) available = extra.available;
      if (extra.error) error = extra.error;
      if (extra.progress) progress = extra.progress;
    }
    announce(true);
  }

  /* ---- network --------------------------------------------------------- */

  let updateSession = null;
  function sessionForUpdates() {
    if (!updateSession) {
      // In memory only, never used for browsing: no cookies, no cache, no profile.
      updateSession = session.fromPartition('nimbus-updater', { cache: false });
      updateSession.setUserAgent(String(updateSession.getUserAgent()).replace(/\s(?:Electron|nimbus-browser|Nimbus)\/\S+/gi, '').trim());
    }
    return updateSession;
  }

  function urlAllowed(value) {
    let parsed;
    try {
      parsed = new URL(value);
    } catch (err) {
      return false;
    }
    if (parsed.username || parsed.password) return false;
    if (!app.isPackaged) return parsed.origin === base;
    return parsed.protocol === 'https:' && HOST_RE.test(parsed.hostname) && (parsed.port === '' || parsed.port === '443');
  }

  /**
   * GET a URL into memory. Every redirect is checked; more than `maxBytes`
   * (announced or actually sent) stops the transfer.
   */
  function download(url, maxBytes, onProgress) {
    return new Promise((resolve, reject) => {
      if (!urlAllowed(url)) {
        reject(fail('server', 'address not allowed'));
        return;
      }
      let done = false;
      let request = null;
      let idle = null;
      let redirects = 0;
      const finish = (err, value) => {
        if (done) return;
        done = true;
        clearTimeout(idle);
        if (err) {
          try {
            request.abort();
          } catch (inner) {
            // already over
          }
          reject(err);
        } else {
          resolve(value);
        }
      };
      const touch = () => {
        clearTimeout(idle);
        idle = setTimeout(() => finish(fail('offline', 'timed out')), IDLE_TIMEOUT_MS);
      };
      try {
        request = net.request({
          method: 'GET',
          url,
          session: sessionForUpdates(),
          redirect: 'manual',
          credentials: 'omit',
          useSessionCookies: false,
          cache: 'no-store'
        });
      } catch (err) {
        reject(fail('offline', err && err.message));
        return;
      }
      touch();
      request.on('redirect', (statusCode, method, redirectUrl) => {
        redirects += 1;
        if (redirects > MAX_REDIRECTS || !urlAllowed(redirectUrl)) {
          finish(fail('server', 'unexpected redirect'));
          return;
        }
        touch();
        request.followRedirect();
      });
      request.on('response', (response) => {
        touch();
        if (response.statusCode !== 200) {
          finish(fail(response.statusCode === 404 ? 'not-found' : 'server', 'HTTP ' + response.statusCode));
          return;
        }
        const announced = Number(response.headers['content-length']);
        if (Number.isFinite(announced) && announced > maxBytes) {
          finish(fail('too-large'));
          return;
        }
        const chunks = [];
        let received = 0;
        response.on('data', (chunk) => {
          if (done) return;
          received += chunk.length;
          if (received > maxBytes) {
            finish(fail('too-large'));
            return;
          }
          chunks.push(chunk);
          touch();
          if (onProgress) onProgress(received);
        });
        response.on('end', () => finish(null, Buffer.concat(chunks)));
        response.on('error', (err) => finish(fail('offline', err && err.message)));
        response.on('aborted', () => finish(fail('offline', 'connection closed')));
      });
      request.on('error', (err) => finish(fail('offline', err && err.message)));
      request.on('abort', () => finish(fail('offline', 'aborted')));
      request.end();
    });
  }

  /* ---- staging --------------------------------------------------------- */

  async function removeDir(dir) {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }

  async function renameDir(from, to) {
    // On Windows a scanner or the indexer can hold a fresh file for a moment.
    let lastError = null;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        await fs.promises.rename(from, to);
        return;
      } catch (err) {
        lastError = err;
        await new Promise((resolve) => setTimeout(resolve, 150 * (attempt + 1)));
      }
    }
    throw lastError;
  }

  /** Unpack a verified package and put it in place as versions/<version>/. */
  async function stage(manifest, buffer) {
    let plan;
    try {
      plan = unzip.plan(buffer, UNZIP_LIMITS);
    } catch (err) {
      throw fail(err && err.code === 'too-large' ? 'too-large' : 'bad-package', err && err.code);
    }
    const names = plan.files.map((file) => file.name);
    if (!names.every(core.isPayloadName)) throw fail('bad-package', 'unexpected file');
    if (names.indexOf('package.json') === -1 || names.indexOf(core.ENTRY.join('/')) === -1) throw fail('bad-package', 'incomplete');

    const work = path.join(p.tmp, 'stage-' + process.pid + '-' + Date.now().toString(36));
    try {
      try {
        await unzip.extract(buffer, work, UNZIP_LIMITS);
      } catch (err) {
        if (err && /^(unsupported-zip|unsafe-zip)$/.test(err.code)) throw fail('bad-package', err.code);
        if (err && err.code === 'too-large') throw fail('too-large');
        throw fail('disk', err && err.message);
      }
      const pkg = core.readJson(path.join(work, 'package.json'));
      if (!pkg || pkg.version !== manifest.version) throw fail('bad-package', 'version mismatch');
      try {
        core.writeJson(path.join(work, 'staged.json'), {
          format: core.FORMAT,
          version: manifest.version,
          electron: manifest.electron,
          sha256: manifest.sha256,
          size: manifest.size,
          stagedAt: Date.now()
        });
        await fs.promises.mkdir(p.versions, { recursive: true });
        const target = p.version(manifest.version);
        // Only ever a version newer than the running one, so never running code.
        await removeDir(target);
        await renameDir(work, target);
      } catch (err) {
        throw fail('disk', err && err.message);
      }
    } finally {
      await removeDir(work).catch(() => {});
    }
    if (!core.readStaged(userData, manifest.version)) throw fail('disk', 'staged copy incomplete');
  }

  /* ---- check ----------------------------------------------------------- */

  async function runCheck() {
    setPhase('checking');
    // Never while the start-up tidying could still empty tmp/.
    await cleanOnce();
    lastAttempt = Date.now();
    let manifest;
    try {
      const body = await download(base + '/latest/download/' + MANIFEST_NAME, MAX_MANIFEST_BYTES, null);
      let parsed = null;
      try {
        parsed = JSON.parse(body.toString('utf8'));
      } catch (err) {
        parsed = null;
      }
      manifest = core.cleanManifest(parsed);
      if (!manifest) throw fail('bad-manifest');
    } catch (err) {
      // The server answered (there is nothing to fetch, or nothing usable):
      // that was a check. No answer at all is tried again sooner.
      if (err.code === 'not-found' || err.code === 'bad-manifest') noteChecked();
      throw err;
    }
    noteChecked();
    notes = manifest.notes;

    // No downgrade, and nothing to do for the version already running.
    if (!core.isNewer(manifest.version, currentVersion)) {
      setPhase('up-to-date', { available: '' });
      return;
    }
    if (ready && !core.isNewer(manifest.version, ready)) {
      setPhase('idle', { available: ready });
      return;
    }
    if (manifest.electron !== process.versions.electron || manifest.loaderApi > boot.api) {
      setPhase('full-download', { available: manifest.version });
      return;
    }
    if (core.hasFailed(core.readState(userData), manifest.version, manifest.sha256)) {
      setPhase('bad-update', { available: manifest.version });
      return;
    }
    if (manifest.size > MAX_PAYLOAD_BYTES) throw fail('too-large');

    setPhase('downloading', { available: manifest.version, progress: { received: 0, total: manifest.size } });
    const url = base + '/download/v' + manifest.version + '/' + manifest.payload;
    // One byte more than promised is already too much.
    const buffer = await download(url, manifest.size, (received) => {
      progress = { received, total: manifest.size };
      announce(false);
    });
    if (buffer.length !== manifest.size) throw fail('checksum', 'size');
    if (crypto.createHash('sha256').update(buffer).digest('hex') !== manifest.sha256) throw fail('checksum');
    await stage(manifest, buffer);
    ready = manifest.version;
    setPhase('idle', { available: manifest.version });
  }

  function noteChecked() {
    prefs.lastCheck = Date.now();
    savePrefs();
  }

  /** Look for an update now (and download it). Resolves with the status. */
  function check() {
    if (!enabled) return Promise.resolve(status());
    if (!inFlight) {
      inFlight = runCheck().catch((err) => {
        const code = err && Object.prototype.hasOwnProperty.call(MESSAGES, err.code) ? err.code : 'server';
        setPhase('failed', { error: { code, message: MESSAGES[code] } });
      }).then(() => {
        inFlight = null;
        return status();
      });
    }
    return inFlight;
  }

  function autoTick() {
    if (!enabled || !prefs.auto || inFlight) return;
    const now = Date.now();
    // A clock set back must not stop checks for good.
    const sinceCheck = prefs.lastCheck > now ? AUTO_INTERVAL_MS : now - prefs.lastCheck;
    if (sinceCheck < AUTO_INTERVAL_MS) return;
    if (lastAttempt && now - lastAttempt < RETRY_INTERVAL_MS) return;
    check();
  }

  function setAuto(on) {
    if (!enabled) return status();
    prefs.auto = on === true;
    savePrefs();
    announce(true);
    return status();
  }

  /* ---- start-up house-keeping ------------------------------------------ */

  /**
   * Remove what no start can use any more: scratch files, and every staged
   * version except the one that is running. (Anything else in versions/ at
   * this point was passed over or rolled back by the loader; what this run
   * stages comes later.) The running version's folder is never touched.
   */
  let cleaning = null;
  function cleanOnce() {
    if (!cleaning) cleaning = cleanUp().catch(() => {});
    return cleaning;
  }

  async function cleanUp() {
    if (!enabled) return;
    await removeDir(p.tmp).catch(() => {});
    let names = [];
    try {
      names = await fs.promises.readdir(p.versions);
    } catch (err) {
      names = [];
    }
    for (const name of names) {
      if (boot.staged && name === boot.version) continue;
      if (name === ready) continue;
      await removeDir(path.join(p.versions, name)).catch(() => {});
    }
    // Failures of versions the install has since caught up with say nothing any more.
    try {
      const state = core.readState(userData);
      const kept = state.failed.filter((item) => core.isNewer(item.version, boot.bundledVersion));
      if (kept.length !== state.failed.length) {
        state.failed = kept;
        core.writeState(userData, state);
      }
    } catch (err) {
      // Tried again at the next start.
    }
  }

  /** A window has loaded: the running update is good (see loader.js). */
  let markedGood = false;
  function noteWindowLoaded() {
    if (markedGood || !enabled || !boot.staged) return;
    markedGood = true;
    try {
      const state = core.readState(userData);
      if (state.boot && state.boot.version === boot.version && state.boot.status === 'pending') {
        state.boot.status = 'good';
        core.writeState(userData, state);
      }
    } catch (err) {
      markedGood = false;
    }
  }

  let timers = [];
  function start() {
    if (!enabled) return;
    const delay = Number(testEnv('NIMBUS_TEST_UPDATE_DELAY_MS'));
    const first = setTimeout(() => {
      cleanOnce().then(autoTick);
    }, Number.isFinite(delay) && delay > 0 ? delay : STARTUP_DELAY_MS);
    const again = setInterval(autoTick, HOUR);
    for (const timer of [first, again]) {
      if (typeof timer.unref === 'function') timer.unref();
    }
    timers = [first, again];
  }

  /* ---- restart --------------------------------------------------------- */

  let restartWanted = false;
  let restartHooked = false;

  /**
   * Quit and start again, only on the user's request. The tabs of the
   * window that opens first come back once, whatever "On startup" says.
   */
  function restart() {
    if (!enabled || !ready) return false;
    restartWanted = true;
    prefs.restoreOnce = true;
    savePrefs();
    if (!restartHooked) {
      restartHooked = true;
      // Registered after main.js's own listener, so it sees whether the quit
      // was refused ("Keep downloading"). A quit that is only postponed
      // (clearing a copied password) is asked for again within half a second.
      app.on('before-quit', (event) => {
        if (!restartWanted || !event.defaultPrevented) return;
        setTimeout(() => {
          if (!restartWanted) return;
          restartWanted = false;
          prefs.restoreOnce = false;
          savePrefs();
        }, 1500);
      });
      app.on('will-quit', () => {
        if (!restartWanted) return;
        restartWanted = false;
        if (testEnv('NIMBUS_TEST_UPDATE_NO_RELAUNCH') !== '1') app.relaunch();
      });
    }
    app.quit();
    return true;
  }

  /** True once, at the start that follows "Restart to update". */
  function takeRestoreOnce() {
    const value = restoreOnce;
    restoreOnce = false;
    return value;
  }

  function stop() {
    for (const timer of timers) clearTimeout(timer);
    timers = [];
    if (broadcastTimer) clearTimeout(broadcastTimer);
    broadcastTimer = null;
  }

  return { status, check, setAuto, restart, start, stop, noteWindowLoaded, takeRestoreOnce };
}

module.exports = { create };
