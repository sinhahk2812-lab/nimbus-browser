'use strict';

/**
 * Nimbus — start-up loader (the package's `main`).
 *
 * Chooses the application code to run: the copy in the install folder
 * ("bundled"), or a newer copy that the updater (updater.js) downloaded,
 * verified and unpacked under <userData>/app-updates/versions/ ("staged").
 * Nothing is ever written into the install folder, so updating works when
 * that folder is read-only, and nothing replaces code that is running.
 *
 * THIS FILE IS ONLY EVER REPLACED BY A FULL DOWNLOAD. A staged update brings
 * its own copy of it, which is never run: the loader in the install folder
 * starts `src/main/main.js` of the staged copy directly. Keep it small, and
 * keep what it shares with the application stable — the files described in
 * update-core.js, and `global.__nimbusBoot`:
 *
 *   { api, enabled, bundledVersion, bundledDir, version, dir, staged,
 *     userData, rolledBack: [version…] }
 *
 * Roll-back: a staged version is marked "pending" before its first start
 * and "good" by the application once a window has loaded. A version still
 * pending at the next start did not get that far: it is put on the failed
 * list and never started again. A version that throws while it is being
 * loaded is treated the same way at once, and Nimbus starts again.
 *
 * Self-update is for the packaged application. Run from source
 * (`npm start`, where Electron reports `app.isPackaged === false`) the
 * loader always runs the checkout, unless the tests switch updating on with
 * NIMBUS_TEST_UPDATE_URL — an environment variable that is not even read in
 * a packaged build.
 */

const path = require('path');
const { app } = require('electron');
const core = require('./update-core');

// The same name main.js sets: it decides where the data folder is.
app.setName('Nimbus');

const bundledDir = path.join(__dirname, '..', '..');
const bundledVersion = String(require(path.join(bundledDir, 'package.json')).version);
const testEnv = (name) => (app.isPackaged ? '' : String(process.env[name] || ''));

const boot = {
  api: core.LOADER_API,
  enabled: app.isPackaged || testEnv('NIMBUS_TEST_UPDATE_URL') !== '',
  bundledVersion,
  bundledDir,
  version: bundledVersion,
  dir: bundledDir,
  staged: false,
  userData: '',
  rolledBack: []
};

function chooseStaged() {
  if (!boot.enabled) return null;
  // A second instance only hands its command line to the first one and
  // quits (main.js): it must not touch the start-up state. Asking for the
  // lock twice in one process is harmless; main.js asks again.
  if (!app.requestSingleInstanceLock()) return null;
  let userData;
  try {
    userData = app.getPath('userData');
  } catch (err) {
    return null;
  }
  boot.userData = userData;
  const decision = core.decide({
    bundledVersion,
    electron: process.versions.electron,
    state: core.readState(userData),
    staged: core.listStaged(userData)
  });
  boot.rolledBack = decision.rolledBack;
  if (decision.changed) {
    try {
      core.writeState(userData, decision.state);
    } catch (err) {
      // Without the "pending" mark a broken update could not be rolled back.
      return null;
    }
  }
  return decision.run;
}

function startBundled() {
  require('./main.js');
}

let staged = null;
try {
  staged = chooseStaged();
} catch (err) {
  staged = null;
}

if (!staged) {
  global.__nimbusBoot = Object.freeze(boot);
  startBundled();
} else {
  boot.version = staged.version;
  boot.dir = staged.dir;
  boot.staged = true;
  global.__nimbusBoot = Object.freeze(boot);
  app.setVersion(staged.version);
  try {
    require(staged.entry);
  } catch (error) {
    // The update cannot even be loaded. Its code may have half-initialised
    // the process, so the bundled code is not started on top of it: the
    // version is marked as failed and Nimbus starts again.
    let marked = false;
    try {
      const state = core.readState(boot.userData);
      core.addFailed(state, staged.version, staged.sha256, 'failed to load: ' + String(error && error.message ? error.message : error));
      state.boot = null;
      core.writeState(boot.userData, state);
      marked = true;
    } catch (err) {
      marked = false;
    }
    if (!marked) throw error;
    console.error('[nimbus] update ' + staged.version + ' could not be loaded; going back to ' + bundledVersion + ':',
      error && error.message ? error.message : error);
    if (testEnv('NIMBUS_TEST_UPDATE_NO_RELAUNCH') !== '1') app.relaunch();
    app.exit(1);
  }
}
