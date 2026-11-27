'use strict';

/**
 * The request guard.
 *
 * Electron stops calling the chrome.webRequest listeners of extensions in a
 * session as soon as the application itself listens on that session's
 * `webRequest`. Nimbus used to filter requests that way (third-party cookies,
 * Do Not Track), so no extension could see or block a request.
 *
 * For the sessions that load extensions (the normal windows of a profile)
 * the same filtering is therefore done by an extension of Nimbus's own: a
 * Manifest V2 background page that Chromium treats like any other
 * webRequest extension, next to the user's. Its files are in ./guard/. This
 * module copies them to the data folder (Chromium cannot load an extension
 * out of a packaged application archive), loads the extension into a session
 * and talks to its background page.
 *
 * sessions.js decides when the guard is used and what happens when it is not
 * available.
 */

const fs = require('fs');
const path = require('path');
const { webContents } = require('electron');

const SOURCE_DIR = path.join(__dirname, 'guard');
/** Extension file -> where its text comes from. */
const FILES = {
  'manifest.json': path.join(SOURCE_DIR, 'manifest.json'),
  'module.js': path.join(SOURCE_DIR, 'module.js'),
  // The same third-party rule as the main process (urls.isThirdParty).
  'urls.js': path.join(__dirname, 'urls.js'),
  'background.js': path.join(SOURCE_DIR, 'background.js')
};
const DIR_NAME = 'request-guard';
const START_TIMEOUT_MS = 5000;
const CALL_TIMEOUT_MS = 3000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout(promise, ms, what) {
  let timer = null;
  const limit = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(what + ' took too long')), ms);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

/** Write the extension's files under `userData` (only what changed). Returns its folder. */
function prepare(userData) {
  const dir = path.join(userData, DIR_NAME);
  fs.mkdirSync(dir, { recursive: true });
  for (const name of Object.keys(FILES)) {
    const wanted = fs.readFileSync(FILES[name], 'utf8');
    const target = path.join(dir, name);
    let current = null;
    try {
      current = fs.readFileSync(target, 'utf8');
    } catch (err) {
      current = null;
    }
    if (current !== wanted) fs.writeFileSync(target, wanted);
  }
  return dir;
}

function backgroundOf(ses, id) {
  const prefix = 'chrome-extension://' + id + '/';
  return webContents.getAllWebContents().find((wc) => !wc.isDestroyed() && wc.session === ses &&
    wc.getType() === 'backgroundPage' && wc.getURL().indexOf(prefix) === 0) || null;
}

/** Call nimbusGuard.<method>(...args) in the background page. Rejects unless it answers 'ok'. */
async function call(handle, method, args) {
  if (!handle || !handle.contents || handle.contents.isDestroyed() || handle.contents.isCrashed()) throw new Error('the request guard is not running');
  const code = 'window.nimbusGuard.' + method + '.apply(null, ' + JSON.stringify(args || []) + ')';
  const answer = await withTimeout(handle.contents.executeJavaScript(code), CALL_TIMEOUT_MS, 'the request guard');
  if (answer !== 'ok') throw new Error('the request guard did not answer');
  return answer;
}

/**
 * Load the guard into `ses` and wait until its background page answers with
 * `config` applied. Resolves a handle { id, contents }; rejects when it does
 * not come up in time (the extension is then removed again).
 */
async function load(ses, dir, config) {
  const started = Date.now();
  const extension = await withTimeout(ses.extensions.loadExtension(dir, { allowFileAccess: false }), START_TIMEOUT_MS, 'loading the request guard');
  const handle = { id: extension.id, contents: null };
  try {
    for (;;) {
      handle.contents = backgroundOf(ses, extension.id);
      if (handle.contents && !handle.contents.isLoadingMainFrame()) {
        try {
          await call(handle, 'configure', [config]);
          return handle;
        } catch (err) {
          // Its scripts have not run yet.
        }
      }
      if (Date.now() - started > START_TIMEOUT_MS) throw new Error('the request guard did not start');
      await sleep(25);
    }
  } catch (err) {
    unload(ses, handle);
    throw err;
  }
}

function unload(ses, handle) {
  try {
    if (handle && ses.extensions.getExtension(handle.id)) ses.extensions.removeExtension(handle.id);
  } catch (err) {
    // The session is going away.
  }
}

module.exports = { prepare, load, unload, call, DIR_NAME };
