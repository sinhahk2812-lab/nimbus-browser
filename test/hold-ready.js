'use strict';

/**
 * Loaded into the app's main process before the app itself (test/lib.js
 * launches Electron with `-r <this file>`).
 *
 * Playwright connects to the app in two steps: first to the Node inspector,
 * then to Chromium's DevTools. Only <webview> guests that are created after
 * the second connection become pages it can drive; one that already exists
 * is announced to it as a "webview" target, which Playwright ignores for
 * good. Left alone, the app opens its first window while Playwright is still
 * connecting, and on a busy machine the first tab is sometimes there first:
 * the run then fails with "timed out waiting for the active tab to be
 * reachable".
 *
 * So the app's 'ready' is held back here until launch() (test/lib.js) has
 * both connections and calls __nimbusTestReleaseReady(). Nothing else about
 * the app changes.
 */

const { app } = require('electron');

const realReady = app.whenReady();
const emit = app.emit.bind(app);
let readyArgs = [];
let released = false;
let release = null;
const heldReady = new Promise((resolve) => { release = resolve; });

app.emit = (event, ...args) => {
  if (event === 'ready' && !released) {
    readyArgs = args;
    return app.listenerCount('ready') > 0;
  }
  return emit(event, ...args);
};
app.isReady = () => released;
app.whenReady = () => heldReady;

global.__nimbusTestReleaseReady = async () => {
  if (released) return;
  await realReady;
  released = true;
  release();
  emit('ready', ...readyArgs);
};
