'use strict';

/**
 * Nimbus end-to-end test.
 *
 *   xvfb-run -a node test/e2e.js        (npm test)
 *
 * Drives the real application (main process, browser UI and the nimbus://
 * pages) with Playwright's Electron support against a web server started in
 * this file. Nothing here reaches the internet. Every console error, page
 * error and uncaught exception seen in the main process, the browser UI or
 * any tab during the run fails the test.
 */

const fs = require('fs');
const path = require('path');
const {
  FIND_WORD, FIND_COUNT, sleep, waitFor, assert, assertEqual, tempDir, closedPort, startServer, checkPrivacy, launch, makeDriver
} = require('./lib');
const profileSteps = require('./profiles.e2e');
const passwordSteps = require('./passwords.e2e');
const regressionSteps = require('./regressions.e2e');
const extensionSteps = require('./extensions.e2e');
const tabMoveSteps = require('./tabmove.e2e');
const updateSteps = require('./update.e2e');
const chromeImportSteps = require('./chrome-import.e2e');

const results = [];
const problems = [];
const scratchDirs = [];

// NIMBUS_E2E_ONLY=profiles,passwords runs only those parts of the suite (to
// loop one part while chasing an intermittent failure). The parts are: unit,
// core, profiles, passwords, regressions, extensions, tabmove, update. The app is still
// launched the same way; steps of the other parts are skipped, not counted.
// The profiles part checks data the core part created, so core runs with it.
const GROUPS = ['unit', 'core', 'profiles', 'passwords', 'regressions', 'extensions', 'tabmove', 'update', 'chromeImport'];
const only = String(process.env.NIMBUS_E2E_ONLY || '').split(',').map((name) => name.trim()).filter(Boolean);
for (const name of only) {
  if (GROUPS.indexOf(name) === -1) throw new Error('NIMBUS_E2E_ONLY: unknown part ' + JSON.stringify(name) + ' (parts: ' + GROUPS.join(', ') + ')');
}
if (only.indexOf('profiles') !== -1 && only.indexOf('core') === -1) only.unshift('core');
const wants = (group) => !only.length || only.indexOf(group) !== -1;
let group = 'unit';

async function step(name, fn) {
  if (!wants(group)) return;
  const started = Date.now();
  try {
    await fn();
    results.push({ name, passed: true, ms: Date.now() - started });
    console.log('  PASS  ' + name + '  (' + (Date.now() - started) + ' ms)');
  } catch (err) {
    const full = String(err && err.message ? err.message : err);
    const message = full.split('\n')[0];
    results.push({ name, passed: false, ms: Date.now() - started, error: message });
    console.log('  FAIL  ' + name + '\n        ' + full.split('\n').slice(0, 14).join('\n        '));
    const at = String(err && err.stack ? err.stack : '').split('\n').find((line) => /e2e\.js:\d+/.test(line));
    if (at) console.log('        ' + at.trim());
  }
}

/** Is `selector` rendered (not hidden, has a box)? */
function visible(page, selector) {
  return page.evaluate((sel) => {
    const node = document.querySelector(sel);
    if (!node) return false;
    const rect = node.getBoundingClientRect();
    return !node.hidden && getComputedStyle(node).visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
  }, selector);
}

function text(page, selector) {
  return page.evaluate((sel) => {
    const node = document.querySelector(sel);
    return node ? (node.textContent || '').trim() : null;
  }, selector);
}

function themeOf(page) {
  return page.evaluate(() => {
    const root = document.documentElement;
    return {
      theme: root.getAttribute('data-theme'),
      accent: root.getAttribute('data-accent'),
      density: root.getAttribute('data-density'),
      isPrivate: root.getAttribute('data-private'),
      background: getComputedStyle(document.body).backgroundColor,
      accentColor: getComputedStyle(root).getPropertyValue('--accent').trim()
    };
  });
}

/** Relative luminance (0–1) of an "rgb(r, g, b)" string. */
function luminance(rgb) {
  const parts = (String(rgb).match(/[\d.]+/g) || []).slice(0, 3).map(Number);
  if (parts.length < 3) return NaN;
  const [r, g, b] = parts.map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

async function main() {
  const userDataDir = tempDir('nimbus-e2e-profile-');
  // The collections of the first profile (features spec F1.3).
  const profileDir = path.join(userDataDir, 'profiles', 'default');
  const downloadDir = tempDir('nimbus-e2e-downloads-');
  const server = await startServer();
  const base = server.base;
  const hostLabel = '127.0.0.1:' + server.port;
  console.log('Nimbus end-to-end test');
  console.log('  profile   ' + userDataDir);
  console.log('  downloads ' + downloadDir);
  console.log('  site      ' + base + '\n');

  /* ======================================================================
   * 0. Profiles: registry and migration (plain Node, then a legacy data directory)
   * ==================================================================== */
  await step('profiles: registry, migration and house-keeping rules (plain Node, no app)', async () => {
    profileSteps.unitChecks(scratchDirs);
  });
  if (wants('unit')) await profileSteps.migrationRun({ step, launch, makeDriver, problems, scratchDirs });
  await step('passwords: csv.js and vault.js rules — parsing, exact-origin matching, encryption at rest, import and export (plain Node, no app)', async () => {
    await passwordSteps.unitChecks(scratchDirs);
  });

  await step('extensions: unzip.js, crx.js and the manifest rules — archives that lie or try to escape, limits, CRX2/CRX3 headers, access sentences and warnings (plain Node, no app)', async () => {
    await extensionSteps.unitChecks(scratchDirs);
  });

  await step('update: version comparison, manifest rules, the loader\u2019s start-up decision and roll-back, and the release script (plain Node, no app)', async () => {
    updateSteps.unitChecks(scratchDirs);
  });

  await step('chrome-import: decryptors (Linux v10 "peanuts", Windows v10 GCM, v20 reported) and the Chrome-format parsers (plain Node, no app)', async () => {
    chromeImportSteps.unitChecks(scratchDirs);
  });

  group = 'core';
  let lateServer = null;
  let session = wants('core') ? await launch({ userDataDir, problems }) : null;
  let { app, ui } = session || {};
  let d = session ? makeDriver(app, ui) : null;

  /** A point inside the page area, in window coordinates (clicks there go to the active tab's page). */
  const contentPoint = () => ui.evaluate(() => {
    const rect = document.getElementById('content').getBoundingClientRect();
    return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height * 0.75) };
  });

  /* ======================================================================
   * 1. Boot
   * ==================================================================== */
  await step('boot: one window, new tab page served from nimbus://newtab/ with real data', async () => {
    const guest = await d.waitForActive('nimbus://newtab/');
    const list = await d.tabs();
    assertEqual(list.length, 1, 'tab count at boot');
    assertEqual(list[0].title, 'New tab', 'title of the first tab');
    const chrome = await ui.evaluate(() => ({
      hasBridge: typeof window.nimbus === 'object' && !!window.nimbus.bootstrap,
      mockEmit: typeof window.nimbus.__emit,
      partition: window.nimbus.bootstrap.partition,
      isPrivate: window.nimbus.bootstrap.isPrivate,
      settingsTheme: window.nimbus.bootstrap.settings && window.nimbus.bootstrap.settings.theme,
      placeholder: document.getElementById('omnibox-input').placeholder,
      focused: document.activeElement && document.activeElement.id,
      theme: document.documentElement.getAttribute('data-theme'),
      platform: document.documentElement.getAttribute('data-platform'),
      wco: document.documentElement.getAttribute('data-wco')
    }));
    assert(chrome.hasBridge, 'window.nimbus comes from the preload');
    assertEqual(chrome.mockEmit, 'undefined', 'the browser-UI mock is inert');
    assertEqual(chrome.partition, 'persist:nimbus', 'bootstrap partition');
    assertEqual(chrome.isPrivate, false, 'bootstrap isPrivate');
    assertEqual(chrome.settingsTheme, 'system', 'bootstrap settings are the defaults');
    assertEqual(chrome.placeholder, 'Search or enter address', 'omnibox placeholder');
    assertEqual(chrome.focused, 'omnibox-input', 'the address bar has focus on a new tab');
    assertEqual(chrome.theme, 'system', 'data-theme on the browser UI');
    assertEqual(chrome.platform, process.platform, 'data-platform');

    const page = await guest.evaluate(() => ({
      url: location.href,
      hasApi: typeof window.nimbusPage === 'object' && !!window.nimbusPage.bootstrap,
      mock: typeof window.NimbusMockPage,
      isMock: window.PageKit.isMock,
      title: document.title,
      theme: document.documentElement.getAttribute('data-theme'),
      clock: document.getElementById('nt-time').textContent,
      clockHidden: document.getElementById('nt-clock').hidden,
      tiles: document.querySelectorAll('.nt-tile').length,
      addTile: !!document.getElementById('nt-add'),
      firstRun: !document.getElementById('nt-first-run').hidden && document.getElementById('nt-first-run').textContent,
      recentHidden: document.getElementById('nt-recent').hidden,
      stylesheets: document.styleSheets.length,
      tokens: getComputedStyle(document.documentElement).getPropertyValue('--surface-page').trim(),
      pageCss: getComputedStyle(document.getElementById('nt-title')).position,
      newtabCss: getComputedStyle(document.getElementById('nt-time')).fontSize,
      background: getComputedStyle(document.body).backgroundColor
    }));
    assertEqual(page.url, 'nimbus://newtab/', 'guest URL');
    assert(page.hasApi, 'window.nimbusPage comes from page-preload.js');
    assertEqual(page.mock, 'undefined', 'the page mock is inert');
    assertEqual(page.isMock, false, 'PageKit uses the real API');
    assertEqual(page.title, 'New tab', 'document title');
    assert(/\d{1,2}:\d{2}/.test(page.clock) && !page.clockHidden, 'clock is shown', page.clock);
    // The mock ships eight tiles and six bookmarks; a fresh real profile has neither.
    assertEqual(page.tiles, 1, 'only the "Add shortcut" tile on first run');
    assert(page.addTile, 'the "Add shortcut" tile exists');
    assertEqual(page.firstRun, 'Sites you visit often will appear here.', 'first-run hint');
    assertEqual(page.recentHidden, true, 'no recent bookmarks on a fresh profile');
    assertEqual(page.stylesheets, 3, 'three stylesheets are attached');
    assert(/^#[0-9a-f]{6}$/i.test(page.tokens), 'nimbus://shared/tokens.css is applied (--surface-page)', page.tokens);
    assertEqual(page.pageCss, 'absolute', 'nimbus://common/page.css is applied (.sr-only)');
    assertEqual(page.newtabCss, '64px', 'newtab.css is applied (clock uses --text-display)');
    const real = await guest.evaluate(async () => ({
      shortcuts: await window.nimbusPage.shortcuts.list(),
      top: await window.nimbusPage.history.topSites(12),
      bookmarks: (await window.nimbusPage.bookmarks.list()).map((node) => node.id),
      info: await window.nimbusPage.appInfo()
    }));
    assertEqual(JSON.stringify(real.shortcuts), '[]', 'shortcuts.list() from the store');
    assertEqual(JSON.stringify(real.top), '[]', 'history.topSites() from the store');
    assertEqual(JSON.stringify(real.bookmarks), '["bar","other"]', 'bookmarks.list() from the store');
    assertEqual(real.info.name, 'Nimbus', 'appInfo().name');
    assert(/^\d+\./.test(real.info.electron) && /^\d+\./.test(real.info.chrome), 'appInfo() versions', real.info);
    assertEqual(await text(ui, '.bm-empty'), 'Bookmarks you add to the bar show up here.', 'empty bookmarks bar copy');
  });

  /* ======================================================================
   * 2. Settings: local search engine + download folder (real controls)
   * ==================================================================== */
  let settingsGuest = null;
  await step('settings: open with the Settings command; point search engine and download folder at the test fixtures', async () => {
    await d.menuCommand('Settings');
    settingsGuest = await d.waitForActive('nimbus://settings/');
    assertEqual((await d.tabs()).length, 1, 'the untouched new tab is reused for Settings');
    assertEqual(await settingsGuest.evaluate(() => typeof window.NimbusMockPage), 'undefined', 'settings page uses the real API');
    await waitFor(() => settingsGuest.evaluate(() => document.querySelectorAll('#search-engine option').length === 6), 'the six default engines in the select');
    assert(/^Version \d+\.\d+\.\d+$/.test(await text(settingsGuest, '#about-version')), 'About shows the app version', await text(settingsGuest, '#about-version'));
    assert(/^Electron \d+\.\d+\.\d+ · Chromium \d+$/.test(await text(settingsGuest, '#about-engine')), 'About shows Electron and Chromium', await text(settingsGuest, '#about-engine'));

    // The engine list has no editor in the UI: add the local engine through the page API…
    await settingsGuest.evaluate(async (origin) => {
      const current = await window.nimbusPage.settings.get();
      const engines = current.searchEngines.concat([{
        id: 'local', name: 'Local Search', searchUrl: origin + '/search?q=%s', suggestUrl: origin + '/suggest?q=%s'
      }]);
      await window.nimbusPage.settings.set({ searchEngines: engines });
    }, base);
    await waitFor(() => settingsGuest.evaluate(() => document.querySelectorAll('#search-engine option').length === 7), 'the new engine to appear in the select');
    // …and choose it with the real control.
    await settingsGuest.locator('#search-engine').selectOption('local');
    await waitFor(async () => (await d.settings()).searchEngine === 'local', 'searchEngine to reach the store');

    // "Save files to": the native folder dialog is the only thing replaced.
    await app.evaluate(({ dialog }, dir) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
    }, downloadDir);
    await settingsGuest.locator('#change-download-path').click();
    await waitFor(async () => (await d.settings()).downloadPath === downloadDir, 'downloadPath to reach the store');
    await waitFor(async () => (await settingsGuest.locator('#download-path').getAttribute('title')) === downloadDir, 'the settings row to show the new folder');
  });

  /* ======================================================================
   * 3. Omnibox: URL navigation
   * ==================================================================== */
  await step('omnibox: typing a URL navigates; tab title, favicon and address update', async () => {
    await ui.locator('#new-tab-btn').click();
    await waitFor(async () => (await d.tabs()).length === 2, 'a second tab');
    await d.omnibox(base + '/', { type: true });
    const guest = await d.waitForActive(base + '/');
    assertEqual(await guest.title(), 'Nimbus Test Home', 'page title in the tab contents');
    await waitFor(async () => (await d.activeTab()).title === 'Nimbus Test Home', 'the tab title');
    await waitFor(async () => (await d.activeTab()).favicon === base + '/favicon.png', 'the tab favicon URL');
    const strip = await waitFor(() => ui.evaluate(() => {
      const tab = window.NB.tabs.active();
      const img = tab.el.querySelector('.tab-icon img');
      if (!img || !img.complete || !img.naturalWidth) return null;
      return { src: img.src, width: img.naturalWidth, label: tab.el.getAttribute('aria-label'), selected: tab.el.getAttribute('aria-selected'), shown: tab.el.querySelector('.tab-title').textContent };
    }), 'the favicon image in the tab strip');
    // The browser UI shows icons from data: URLs that main fetched; tab.favicon keeps the address (checked above).
    assertEqual(strip.src.slice(0, 22), 'data:image/png;base64,', 'favicon <img> source');
    assertEqual(strip.shown, 'Nimbus Test Home', 'title in the tab strip');
    assertEqual(strip.selected, 'true', 'the tab is selected');
    const bar = await ui.evaluate(() => ({
      display: document.getElementById('omnibox-display').textContent,
      host: (document.querySelector('#omnibox-display .url-host') || {}).textContent,
      chip: document.getElementById('site-chip').textContent.trim(),
      chipLabel: document.getElementById('site-chip').getAttribute('aria-label'),
      focusedTag: document.activeElement && document.activeElement.tagName,
      windowTitle: document.title,
      starHidden: document.getElementById('btn-star').hidden
    }));
    assertEqual(bar.display, hostLabel, 'clean URL in the address bar');
    assertEqual(bar.host, hostLabel, 'host part of the clean URL');
    assertEqual(bar.chip, 'Not secure', 'site chip label for http');
    assertEqual(bar.chipLabel, 'Connection is not secure. View site information', 'site chip accessible name');
    assertEqual(bar.focusedTag, 'WEBVIEW', 'focus moves to the page after navigating');
    assertEqual(bar.windowTitle, 'Nimbus Test Home – Nimbus', 'window title');
    assertEqual(bar.starHidden, false, 'the star is available on a web page');
    assert(server.requests.some((r) => r.path === '/' && !/Electron|Nimbus/i.test(r.userAgent)), 'the request reached the server with a browser user agent', server.requests.slice(-3));
    // Focusing the address bar shows the full URL, selected.
    await ui.locator('#omnibox').click();
    const focused = await ui.evaluate(() => {
      const input = document.getElementById('omnibox-input');
      return { value: input.value, selected: input.value.slice(input.selectionStart, input.selectionEnd) };
    });
    assertEqual(focused.value, base + '/', 'full URL when the address bar is focused');
    assertEqual(focused.selected, base + '/', 'the URL is selected');
    await d.key('Escape');
  });

  /* ======================================================================
   * 4. Omnibox: search with the configured engine
   * ==================================================================== */
  await step('omnibox: typing words searches with the configured engine (suggestions come from it too)', async () => {
    await ui.locator('#omnibox').click();
    await ui.locator('#omnibox-input').fill('');
    await ui.keyboard.type('cumulus clouds', { delay: 10 });
    const rows = await waitFor(() => ui.evaluate(() => {
      const list = Array.from(document.querySelectorAll('#omnibox-list .omni-row')).map((row) => ({
        primary: (row.querySelector('.omni-primary') || {}).textContent,
        secondary: (row.querySelector('.omni-secondary') || {}).textContent || '',
        selected: row.getAttribute('aria-selected')
      }));
      return list.length >= 4 ? list : null;
    }), 'the suggestions dropdown with engine suggestions');
    assertEqual(rows[0].primary, 'cumulus clouds', 'row 0 is what was typed');
    assertEqual(rows[0].secondary, 'Search with Local Search', 'row 0 names the configured engine');
    assertEqual(rows[0].selected, 'true', 'row 0 is selected');
    assert(rows.some((row) => row.primary === 'cumulus clouds forecast') && rows.some((row) => row.primary === 'cumulus clouds radar'), 'suggestions fetched from the engine', rows);
    assertEqual(await ui.locator('#omnibox-input').getAttribute('aria-expanded'), 'true', 'combobox is expanded');
    assert(server.requests.some((r) => r.path === '/suggest' && r.search === '?q=cumulus%20clouds'), 'the suggestion request hit the configured engine', server.requests.filter((r) => r.path === '/suggest').slice(-2));
    await d.key('Enter');
    const expected = base + '/search?q=cumulus%20clouds';
    const guest = await d.waitForActive(expected);
    assertEqual((await d.activeTab()).url, expected, 'loaded search URL');
    assertEqual(await text(guest, '#query'), 'cumulus clouds', 'the engine received the query');
    await waitFor(async () => (await d.activeTab()).title === 'Results: cumulus clouds', 'search page title');
    assertEqual(await ui.locator('#omnibox-input').getAttribute('aria-expanded'), 'false', 'dropdown closed after Enter');
  });

  /* ======================================================================
   * 5. Back / forward
   * ==================================================================== */
  await step('navigation: back / forward buttons enable, disable and navigate', async () => {
    const nav = () => ui.evaluate(() => ({ back: !document.getElementById('btn-back').disabled, forward: !document.getElementById('btn-forward').disabled }));
    await waitFor(async () => { const s = await nav(); return s.back && !s.forward; }, 'Back enabled and Forward disabled after two pages');
    await ui.locator('#btn-back').click();
    await d.waitForActive(base + '/');
    await waitFor(async () => (await d.activeTab()).url === base + '/', 'the home page after Back');
    await waitFor(async () => { const s = await nav(); return s.back && s.forward; }, 'Back (to the new tab page) and Forward enabled');
    await ui.locator('#btn-back').click();
    await d.waitForActive('nimbus://newtab/');
    await waitFor(async () => { const s = await nav(); return !s.back && s.forward; }, 'Back disabled on the first entry');
    await ui.locator('#btn-forward').click();
    await d.waitForActive(base + '/');
    await d.menuCommand('Forward');
    await d.waitForActive(base + '/search?q=cumulus%20clouds');
    await waitFor(async () => { const s = await nav(); return s.back && !s.forward; }, 'Forward disabled on the last entry');
    await d.menuCommand('Back');
    await d.waitForActive(base + '/');
    assertEqual((await d.activeTab()).title, 'Nimbus Test Home', 'title after going back');
    // A link clicked inside the page is a navigation like any other.
    const guest = await d.activeGuest();
    await guest.locator('#link-second').click();
    await d.waitForActive(base + '/second');
    await waitFor(async () => { const s = await nav(); return s.back && !s.forward; }, 'a new navigation clears Forward');
    await ui.locator('#btn-back').click();
    await d.waitForActive(base + '/');
  });

  /* ======================================================================
   * 6. Tabs
   * ==================================================================== */
  await step('tabs: new / close / reopen / switch with real clicks', async () => {
    // tabs so far: [settings, home]
    await ui.locator('#new-tab-btn').click();
    await waitFor(async () => (await d.tabs()).length === 3, 'a third tab after clicking +');
    let list = await d.tabs();
    assert(list[2].active && list[2].url === 'nimbus://newtab/', 'the new tab is last, active and shows the new tab page', list);
    assertEqual(await ui.evaluate(() => document.activeElement.id), 'omnibox-input', 'focus in the address bar');
    await d.go(base + '/page/1');
    // switch by clicking a tab
    await ui.locator('#tab-' + list[1].id).click();
    await waitFor(async () => (await d.activeTab()).id === list[1].id, 'the clicked tab to become active');
    assertEqual(await ui.evaluate(() => document.getElementById('omnibox-display').textContent), hostLabel, 'address bar follows the active tab');
    const panels = await ui.evaluate(() => Array.from(document.querySelectorAll('.tab-panel')).map((panel) => getComputedStyle(panel).visibility));
    assertEqual(panels.filter((value) => value === 'visible').length, 1, 'exactly one panel is visible');
    // close by clicking the close button of the last tab
    await ui.locator('#tab-' + list[2].id).hover();
    await ui.locator('#tab-' + list[2].id + ' .tab-close').click();
    await waitFor(async () => (await d.tabs()).length === 2, 'two tabs after closing one');
    assert(!(await d.tabs()).some((t) => t.id === list[2].id), 'the closed tab is gone');
    assert(!(await ui.evaluate((id) => !!document.getElementById('panel-' + id), list[2].id)), 'its panel and webview are removed');
    // reopen through the tab context menu (native menu: the row is "clicked" for us)
    await d.pickFromNextNativeMenu('Reopen closed tab');
    await ui.locator('#tab-' + list[1].id).click({ button: 'right' });
    await waitFor(async () => (await d.tabs()).length === 3, 'the closed tab to be reopened');
    await d.waitForActive(base + '/page/1');
    list = await d.tabs();
    assertEqual(list.findIndex((t) => t.active), 2, 'the reopened tab returns to its position');
    const shown = (await d.nativeMenusShown()).pop();
    assertEqual(JSON.stringify(shown), JSON.stringify(['New tab to the right', 'Move tab to new window', 'Reload', 'Duplicate', 'Pin tab', 'Mute tab', 'Close tab', 'Close other tabs', 'Close tabs to the right', 'Reopen closed tab']), 'tab context menu rows');
  });

  await step('tabs: new / close / reopen / switch / pin / duplicate through the command pathway', async () => {
    // tabs: [settings, home, page1*]
    await d.menuCommand('New tab');
    await waitFor(async () => (await d.tabs()).length === 4, 'New tab command');
    assert((await d.activeTab()).url === 'nimbus://newtab/', 'the new tab is active');
    await d.go(base + '/page/2');
    await d.menuCommand('Close tab');
    await waitFor(async () => (await d.tabs()).length === 3, 'Close tab command');
    assertEqual((await d.activeTab()).url, base + '/page/1', 'the left neighbour becomes active when the last tab closes');
    await d.menuCommand('Reopen closed tab');
    await d.waitForActive(base + '/page/2');
    assertEqual((await d.tabs()).length, 4, 'Reopen closed tab command');

    // switching
    await d.menuCommand('Tab 1');
    await waitFor(async () => (await d.tabs())[0].active, 'Tab 1 command');
    await d.menuCommand('Next tab');
    await waitFor(async () => (await d.tabs())[1].active, 'Next tab command');
    await d.menuCommand('Previous tab');
    await waitFor(async () => (await d.tabs())[0].active, 'Previous tab command');
    await d.menuCommand('Previous tab');
    await waitFor(async () => (await d.tabs())[3].active, 'Previous tab wraps to the last tab');
    await d.menuCommand('Tab 2');
    await waitFor(async () => (await d.tabs())[1].active, 'Tab 2 command');
    await d.menuCommand('Last tab');
    await waitFor(async () => (await d.tabs())[3].active, 'Last tab command');

    // duplicate (command)
    await d.menuCommand('Duplicate tab');
    await waitFor(async () => (await d.tabs()).length === 5, 'Duplicate tab command');
    await d.waitForActive(base + '/page/2');
    let list = await d.tabs();
    assert(list[4].active && list[4].url === base + '/page/2' && list[3].url === base + '/page/2', 'the duplicate sits right after the original and is active', list);

    // pin (command): the tab moves into the pinned group
    await d.menuCommand('Pin tab');
    await waitFor(async () => (await d.tabs())[0].pinned, 'Pin tab command');
    list = await d.tabs();
    assert(list[0].url === base + '/page/2' && list[0].active, 'the pinned tab is first and still active', list);
    const pinned = await ui.evaluate(() => {
      const el = document.querySelector('#pinned-tabs .tab');
      return el ? { width: Math.round(el.getBoundingClientRect().width), label: el.getAttribute('aria-label'), titleShown: getComputedStyle(el.querySelector('.tab-title')).display !== 'none' && el.querySelector('.tab-title').getBoundingClientRect().width > 0, close: getComputedStyle(el.querySelector('.tab-close')).display } : null;
    });
    assert(pinned, 'the pinned tab lives in #pinned-tabs');
    assertEqual(pinned.width, 40, 'pinned tab width (--tab-pinned-w)');
    assertEqual(pinned.label, 'Page 2, pinned', 'pinned tab accessible name');
    assertEqual(pinned.titleShown, false, 'a pinned tab shows no title');
    assertEqual(pinned.close, 'none', 'a pinned tab has no close button');
    await d.menuCommand('Pin tab');
    await waitFor(async () => !(await d.tabs()).some((t) => t.pinned), 'Pin tab again unpins');

    // duplicate + pin through the tab context menu (real right-click)
    const target = (await d.tabs()).find((t) => t.url === base + '/page/1');
    await d.pickFromNextNativeMenu('Duplicate');
    await ui.locator('#tab-' + target.id).click({ button: 'right' });
    await waitFor(async () => (await d.tabs()).filter((t) => t.url === base + '/page/1').length === 2, 'Duplicate from the context menu');
    await d.waitForActive(base + '/page/1');
    const copy = await d.activeTab();
    await d.pickFromNextNativeMenu('Pin tab');
    await ui.locator('#tab-' + copy.id).click({ button: 'right' });
    await waitFor(async () => { const t = (await d.tabs()).find((x) => x.id === copy.id); return t && t.pinned; }, 'Pin tab from the context menu');
    await d.pickFromNextNativeMenu('Unpin tab');
    await ui.locator('#tab-' + copy.id).click({ button: 'right' });
    await waitFor(async () => !(await d.tabs()).some((t) => t.pinned), 'Unpin tab from the context menu');
    // tidy up: close the extra tabs, keep [settings, home, page1]
    for (const t of (await d.tabs())) {
      if (t.id === copy.id || t.url === base + '/page/2') {
        await ui.evaluate((id) => window.NB.tabs.activate(id), t.id);
        await d.menuCommand('Close tab');
        await waitFor(async () => !(await d.tabs()).some((x) => x.id === t.id), 'tab ' + t.id + ' to close');
      }
    }
    assertEqual((await d.tabs()).length, 3, 'three tabs remain');
  });

  await step('tabs: a target=_blank link opens a new foreground tab next to its opener', async () => {
    const home = (await d.tabs()).find((t) => t.url === base + '/');
    await ui.locator('#tab-' + home.id).click();
    const guest = await d.waitForActive(base + '/');
    const before = await d.tabs();
    await guest.locator('#link-blank').click();
    await waitFor(async () => (await d.tabs()).length === before.length + 1, 'a new tab for the target=_blank link');
    const opened = await d.waitForActive(base + '/blank-target');
    const list = await d.tabs();
    const openerIndex = list.findIndex((t) => t.id === home.id);
    assert(list[openerIndex + 1].active && list[openerIndex + 1].url === base + '/blank-target', 'the new tab is right of the opener and active', list);
    assertEqual(await opened.title(), 'Opened In New Tab', 'the new tab loaded the link target');
    assertEqual(list[openerIndex].url, base + '/', 'the opener stays where it was');
    assertEqual(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), 1, 'no extra window was created');
    await d.menuCommand('Close tab');
    await waitFor(async () => (await d.tabs()).length === before.length, 'the new tab to close');
  });

  await step('page context menu (native, built by main) opens a link in a background tab', async () => {
    const home = (await d.tabs()).find((t) => t.url === base + '/');
    await ui.locator('#tab-' + home.id).click();
    const guest = await d.waitForActive(base + '/');
    const before = await d.tabs();
    const activeId = home.id;
    await d.pickFromNextNativeMenu('Open link in new tab');
    await guest.locator('#link-second').click({ button: 'right' });
    await waitFor(async () => (await d.tabs()).length === before.length + 1, 'a background tab for the link');
    const shown = (await d.nativeMenusShown()).pop();
    assertEqual(JSON.stringify(shown.slice(0, 4)), JSON.stringify(['Open link in new tab', 'Open link in new window', 'Open link in private window', 'Copy link address']), 'link rows of the page context menu');
    assertEqual(shown[shown.length - 1], 'Inspect', 'the menu ends with Inspect');
    const list = await d.tabs();
    const index = list.findIndex((t) => t.id === activeId);
    assert(list[index].active, 'the current tab stays active', list);
    assertEqual(list[index + 1].url, base + '/second', 'the link opened right of the current tab');
    await waitFor(async () => (await d.tabs())[index + 1].title === 'Second Page', 'the background tab to load');
    await ui.evaluate((id) => window.NB.tabs.close(id), list[index + 1].id);
    await waitFor(async () => (await d.tabs()).length === before.length, 'the background tab to close');
  });

  await step('permission prompt: main asks the browser UI; Block / Allow / remember reach the page', async () => {
    await d.go(base + '/permission');
    const guest = await d.activeGuest();
    const bubble = () => ui.evaluate(() => {
      const node = document.querySelector('.perm-bubble');
      if (!node) return null;
      const box = node.querySelector('input[type="checkbox"]');
      return { title: node.querySelector('.perm-title').textContent, role: node.getAttribute('role'), remember: box ? box.checked : null, focus: document.activeElement ? document.activeElement.textContent : '' };
    });
    await guest.locator('#ask').click();
    const first = await waitFor(bubble, 'the permission bubble');
    assertEqual(first.title, hostLabel + ' wants to send you notifications', 'bubble title');
    assertEqual(first.role, 'alertdialog', 'bubble role');
    assertEqual(first.remember, true, '"Remember my choice" is ticked by default');
    assertEqual(first.focus, 'Block', 'initial focus is on Block');
    // a click in the page does not dismiss it (it is the exception among passive popovers)
    const point = await contentPoint();
    await ui.mouse.click(point.x, point.y);
    await sleep(300);
    assert(await bubble(), 'the permission bubble stays when the page is clicked');
    // Block once, without remembering
    await ui.locator('.perm-bubble input[type="checkbox"]').uncheck();
    await ui.locator('.perm-bubble .btn-secondary').click();
    await waitFor(async () => (await text(guest, '#result')) === 'denied', 'the page to be told "denied"');
    assertEqual(await bubble(), null, 'the bubble closes after answering');
    // ask again: not remembered, so the bubble returns; Allow and remember
    await guest.locator('#ask').click();
    await waitFor(bubble, 'the bubble to come back (the first answer was not remembered)');
    await ui.locator('.perm-bubble .btn-primary').click();
    await waitFor(async () => (await text(guest, '#result')) === 'granted', 'the page to be told "granted"');
    // a third request is answered from the remembered decision, without a bubble
    await guest.evaluate(() => { document.getElementById('result').textContent = 'idle'; });
    await guest.locator('#ask').click();
    await waitFor(async () => (await text(guest, '#result')) === 'granted', 'the remembered decision to answer the next request');
    assertEqual(await bubble(), null, 'no bubble for a remembered decision');
    await ui.locator('#btn-back').click();
    await d.waitForActive(base + '/');
  });

  /* ======================================================================
   * 7. Bookmarks
   * ==================================================================== */
  await step('bookmarks: the star adds a bookmark that shows in the bar and on nimbus://bookmarks/', async () => {
    const home = (await d.tabs()).find((t) => t.url === base + '/');
    await ui.evaluate((id) => window.NB.tabs.activate(id), home.id);
    await d.waitForActive(base + '/');
    assertEqual(await ui.locator('#btn-star').getAttribute('aria-pressed'), 'false', 'star starts unpressed');
    await ui.locator('#btn-star').click();
    await waitFor(() => d.popoverOpen('bookmark'), 'the bookmark bubble');
    assertEqual(await text(ui, '.bubble .bubble-title'), 'Bookmark added', 'bubble title');
    assertEqual(await ui.evaluate(() => document.querySelector('.bubble input.text-input').value), 'Nimbus Test Home', 'name is prefilled with the page title');
    await waitFor(async () => (await ui.locator('#btn-star').getAttribute('aria-pressed')) === 'true', 'the star to be pressed');
    assertEqual(await ui.locator('#btn-star').getAttribute('aria-label'), 'Edit bookmark', 'star label when bookmarked');
    await ui.locator('.bubble .btn-primary').click();
    await waitFor(async () => !(await d.popoverOpen('bookmark')), 'the bubble to close on Done');
    const chip = await waitFor(() => ui.evaluate(() => {
      const node = document.querySelector('#bookmarks-bar .bm-chip');
      return node ? { title: (node.querySelector('.bm-chip-title') || {}).textContent, hasIcon: !!node.querySelector('img, svg') } : null;
    }), 'a chip in the bookmarks bar');
    assertEqual(chip.title, 'Nimbus Test Home', 'chip title');
    assert(!(await ui.evaluate(() => !!document.querySelector('#bookmarks-bar .bm-empty'))), 'the empty-bar hint is gone');
    const stored = await ui.evaluate((url) => window.nimbus.bookmarks.findByUrl(url), base + '/');
    assert(stored && stored.parentId === 'bar' && stored.title === 'Nimbus Test Home' && stored.favicon === base + '/favicon.png', 'bookmark node in the store', stored);

    // the chip's native context menu: rows from main, "Copy link address" done by main
    await d.pickFromNextNativeMenu('Copy link address');
    await ui.locator('#bookmarks-bar .bm-chip').click({ button: 'right' });
    await waitFor(async () => /Link copied/.test((await text(ui, '#toasts .toast')) || ''), 'the "Link copied" toast');
    assertEqual(JSON.stringify((await d.nativeMenusShown()).pop()), JSON.stringify(['Open in new tab', 'Open in new window', 'Open in private window', 'Edit…', 'Copy link address', 'Delete', 'Add folder…', 'Manage bookmarks']), 'bookmark context menu rows');
    assertEqual(await app.evaluate(({ clipboard }) => clipboard.readText()), base + '/', 'the link is on the clipboard');

    // nimbus://bookmarks/ lists it
    await d.menuCommand('Show bookmarks');
    const page = await d.waitForActive('nimbus://bookmarks/');
    assertEqual(await page.evaluate(() => typeof window.NimbusMockPage), 'undefined', 'bookmarks page uses the real API');
    const row = await waitFor(() => page.evaluate(() => {
      const rows = Array.from(document.querySelectorAll('.bm-row'));
      return rows.length ? rows.map((node) => ({ title: node.querySelector('.bm-row-title').textContent, href: node.querySelector('.bm-row-title').getAttribute('href'), meta: node.querySelector('.bm-row-meta').textContent })) : null;
    }), 'rows on the bookmarks page');
    assertEqual(row.length, 1, 'one bookmark row (the mock would show more)');
    assertEqual(row[0].title, 'Nimbus Test Home', 'row title');
    assertEqual(row[0].href, base + '/', 'row link');
    assertEqual(row[0].meta, hostLabel, 'row shows the clean URL');
    // its icon is the data: URL main fetched; the page loads nothing over http(s) itself
    const rowIcon = await waitFor(() => page.evaluate(() => {
      const img = document.querySelector('.bm-row .favicon img');
      return img && img.complete && img.naturalWidth ? img.src.slice(0, 22) : null;
    }), 'the icon of the bookmark row');
    assertEqual(rowIcon, 'data:image/png;base64,', 'bookmark row icon source');
    assertEqual(JSON.stringify(await page.evaluate(() => performance.getEntriesByType('resource').map((entry) => entry.name).filter((name) => /^https?:/i.test(name)))), '[]', 'http(s) loads of the bookmarks page');
    // clicking the chip opens the bookmark in the current tab
    await ui.locator('#bookmarks-bar .bm-chip').click();
    await d.waitForActive(base + '/');
    await ui.locator('#btn-back').click();
    await d.waitForActive('nimbus://bookmarks/');
    // a second bookmark made on the page (dialog) reaches the bar live
    const page2 = await d.activeGuest();
    await page2.locator('#add-bookmark').click();
    await page2.locator('dialog input[name="title"]').fill('Second Page');
    await page2.locator('dialog input[name="url"]').fill(base + '/second');
    await page2.locator('dialog button[type="submit"]').click();
    await waitFor(() => ui.evaluate(() => document.querySelectorAll('#bookmarks-bar .bm-chip').length === 2), 'the bar to show the bookmark added on the page');
    await waitFor(() => page2.evaluate(() => document.querySelectorAll('.bm-row').length === 2), 'the page to list both bookmarks');
  });

  /* ======================================================================
   * 8. History
   * ==================================================================== */
  await step('history: visits are recorded; nimbus://history/ lists and deletes them', async () => {
    const entries = await ui.evaluate(() => window.nimbus.history.search({ limit: 100 }));
    const urls = entries.map((entry) => entry.url);
    for (const wanted of [base + '/', base + '/second', base + '/search?q=cumulus%20clouds', base + '/page/1', base + '/page/2', base + '/blank-target']) {
      assert(urls.indexOf(wanted) !== -1, 'history contains ' + wanted, urls);
    }
    assert(!urls.some((url) => /^nimbus:/.test(url)), 'internal pages are never recorded', urls);
    const homeEntry = entries.find((entry) => entry.url === base + '/');
    assertEqual(homeEntry.title, 'Nimbus Test Home', 'recorded title');
    assertEqual(homeEntry.favicon, base + '/favicon.png', 'recorded favicon');
    assert(homeEntry.visitCount >= 2, 'visit count grows with repeat visits', homeEntry);

    await d.menuCommand('Show history');
    const page = await d.waitForActive('nimbus://history/');
    assertEqual(await page.evaluate(() => typeof window.NimbusMockPage), 'undefined', 'history page uses the real API');
    const rows = await waitFor(() => page.evaluate(() => {
      const list = Array.from(document.querySelectorAll('.history-row')).map((row) => ({ id: row.getAttribute('data-id'), title: row.querySelector('.history-title').textContent, href: row.querySelector('.history-title').getAttribute('href'), host: row.querySelector('.history-host').textContent }));
      return list.length ? list : null;
    }), 'history rows');
    assertEqual(rows.length, entries.length, 'one row per history entry');
    assert(rows.some((row) => row.title === 'Nimbus Test Home' && row.href === base + '/' && row.host === hostLabel), 'the home page row', rows);
    // site icons are data: URLs fetched by main; the page loads nothing over http(s) itself
    const rowIcons = await waitFor(() => page.evaluate(() => {
      const list = Array.from(document.querySelectorAll('.history-row .favicon img'));
      return list.length && list.every((img) => img.complete && img.naturalWidth) ? list.map((img) => img.src.slice(0, 22)) : null;
    }), 'the icons of the history rows');
    assert(rowIcons.every((src) => src === 'data:image/png;base64,'), 'history row icon sources', rowIcons);
    assertEqual(JSON.stringify(await page.evaluate(() => performance.getEntriesByType('resource').map((entry) => entry.name).filter((name) => /^https?:/i.test(name)))), '[]', 'http(s) loads of the history page');
    assert(/^Today · /.test(await text(page, '.day-heading h2')), 'group heading starts with Today', await text(page, '.day-heading h2'));
    // layout: the "Delete day" label ends at the card's edge, and the header actions sit beside the title, right-aligned with the cards
    const layout = await page.evaluate(() => {
      const range = document.createRange();
      range.selectNodeContents(document.querySelector('.day-heading .btn-ghost'));
      const card = document.querySelector('#groups .card').getBoundingClientRect();
      const title = document.querySelector('.page-header h1').getBoundingClientRect();
      const actions = document.getElementById('actions').getBoundingClientRect();
      return { label: Math.round(range.getBoundingClientRect().right - card.right), actions: Math.round(actions.right - card.right), sameRow: actions.top < title.bottom, titleLeft: Math.round(title.left - card.left) };
    });
    assert(Math.abs(layout.label) <= 1 && Math.abs(layout.actions) <= 1 && layout.sameRow && layout.titleLeft === 0, 'history header and day heading line up with the cards', layout);

    // search
    await page.locator('#search').fill('second');
    await waitFor(() => page.evaluate(() => document.querySelectorAll('.history-row').length === 1), 'the list to filter to one row');
    assertEqual(await text(page, '.history-row .history-title'), 'Second Page', 'filtered row');
    assertEqual(await text(page, '#result-line'), '1 result for “second”', 'result line');
    await page.locator('#search').fill('');
    await waitFor(() => page.evaluate((n) => document.querySelectorAll('.history-row').length === n, entries.length), 'the full list again');

    // delete one entry with its row button
    const victim = rows.find((row) => row.href === base + '/blank-target');
    await page.locator('.history-row[data-id="' + victim.id + '"]').hover();
    await page.locator('.history-row[data-id="' + victim.id + '"] button.reveal').click();
    await waitFor(() => page.evaluate((id) => !document.querySelector('.history-row[data-id="' + id + '"]'), victim.id), 'the row to disappear');
    const after = await ui.evaluate(() => window.nimbus.history.search({ limit: 100 }));
    assert(!after.some((entry) => entry.url === base + '/blank-target'), 'the entry is gone from the store');
    assertEqual(after.length, entries.length - 1, 'exactly one entry was removed');
    // the address bar suggests from history
    await ui.locator('#omnibox').click();
    await ui.locator('#omnibox-input').fill('');
    await ui.keyboard.type('long', { delay: 10 });
    await d.key('Escape');
    await d.key('Escape');
  });

  /* ======================================================================
   * 9. Find in page
   * ==================================================================== */
  await step('find in page: reports match counts and steps through matches', async () => {
    const home = (await d.tabs()).find((t) => t.url === base + '/');
    await ui.evaluate((id) => window.NB.tabs.activate(id), home.id);
    await d.go(base + '/long');
    assertEqual(await visible(ui, '#findbar'), false, 'find bar starts hidden');
    await d.menuCommand('Find in page…');
    await waitFor(() => visible(ui, '#findbar'), 'the find bar');
    assertEqual(await ui.evaluate(() => document.activeElement.className), 'find-input', 'focus in the find field');
    await ui.keyboard.type(FIND_WORD, { delay: 10 });
    await waitFor(async () => (await text(ui, '#findbar .find-count')) === '1 of ' + FIND_COUNT, 'the match count "1 of ' + FIND_COUNT + '"');
    await ui.keyboard.press('Enter');
    await waitFor(async () => (await text(ui, '#findbar .find-count')) === '2 of ' + FIND_COUNT, 'Enter to go to match 2');
    await d.menuCommand('Find next');
    await waitFor(async () => (await text(ui, '#findbar .find-count')) === '3 of ' + FIND_COUNT, 'Find next to go to match 3');
    await d.menuCommand('Find previous');
    await waitFor(async () => (await text(ui, '#findbar .find-count')) === '2 of ' + FIND_COUNT, 'Find previous to go back to match 2');
    await ui.locator('#findbar .find-input').fill('nosuchwordanywhere');
    await waitFor(async () => (await text(ui, '#findbar .find-count')) === 'No matches', '"No matches"');
    await d.key('Escape');
    await waitFor(async () => !(await visible(ui, '#findbar')), 'the find bar to close on Escape');
    assertEqual(await ui.evaluate(() => document.activeElement.tagName), 'WEBVIEW', 'focus returns to the page');
  });

  /* ======================================================================
   * 10. Zoom + known issue (a) for the zoom bubble
   * ==================================================================== */
  await step('zoom: changes in steps with the indicator chip; the zoom bubble closes on a click inside the already-focused page', async () => {
    const guest = await d.activeGuest();
    assertEqual(await visible(ui, '#zoom-chip'), false, 'no zoom chip at 100%');
    await d.menuCommand('Zoom in');
    await waitFor(async () => (await text(ui, '#zoom-chip')) === '110%', 'the chip to read 110%');
    assertEqual(await visible(ui, '#zoom-chip'), true, 'zoom chip is visible');
    await waitFor(() => d.popoverOpen('zoom'), 'the zoom bubble after a zoom command');
    assertEqual(await text(ui, '.zoom-bubble .zoom-value'), '110%', 'value in the bubble');
    await d.menuCommand('Zoom in');
    await waitFor(async () => (await text(ui, '#zoom-chip')) === '125%', 'the chip to read 125%');
    await waitFor(async () => Math.abs((await guest.evaluate(() => window.devicePixelRatio)) - 1.25) < 0.01, 'the page to be zoomed to 125%');
    assertEqual(await ui.locator('#zoom-chip').getAttribute('aria-label'), 'Zoom 125%. Change zoom', 'chip accessible name');
    await d.menuCommand('Zoom out');
    await waitFor(async () => (await text(ui, '#zoom-chip')) === '110%', 'Zoom out to 110%');

    // Known issue (a): passive bubble + click in a webview that ALREADY has focus.
    let closedAfter = -1;
    for (let attempt = 0; attempt < 3 && closedAfter < 0; attempt += 1) {
      await ui.evaluate(() => window.NB.tabs.focusPage());
      await waitFor(() => ui.evaluate(() => document.activeElement && document.activeElement.tagName === 'WEBVIEW'), 'the webview to hold focus');
      await d.menuCommand(attempt % 2 === 0 ? 'Zoom in' : 'Zoom out');
      const opened = Date.now();
      await waitFor(() => d.popoverOpen('zoom'), 'the passive zoom bubble', { interval: 20 });
      assertEqual(await ui.evaluate(() => window.NB.pop.current.mode), 'passive', 'the bubble is passive');
      assertEqual(await ui.evaluate(() => document.activeElement.tagName), 'WEBVIEW', 'focus stayed in the page');
      const point = await contentPoint();
      await ui.mouse.click(point.x, point.y);
      try {
        await waitFor(async () => !(await d.popoverOpen('zoom')), 'the bubble to close', { timeout: 700, interval: 20 });
      } catch (err) {
        break;
      }
      const elapsed = Date.now() - opened;
      // The bubble's own timer is 2 s: only a close well before that proves the click did it.
      if (elapsed < 1500) closedAfter = elapsed;
    }
    assert(closedAfter >= 0, 'a click inside the focused page closes the passive zoom bubble (before its 2 s timer)');

    // The chip opens the same bubble as a modal-light popover; Reset returns to 100%.
    await ui.locator('#zoom-chip').click();
    await waitFor(() => d.popoverOpen('zoom'), 'the zoom bubble from the chip');
    assertEqual(await ui.evaluate(() => window.NB.pop.current.mode), 'modal', 'opened by click it is modal-light');
    await ui.locator('.zoom-bubble:not([data-closing]) .btn-ghost').click();
    await waitFor(async () => !(await visible(ui, '#zoom-chip')), 'the chip to hide at 100%');
    await waitFor(async () => Math.abs((await guest.evaluate(() => window.devicePixelRatio)) - 1) < 0.01, 'the page to be back at 100%');
    if (await d.popoverOpen('zoom')) await d.key('Escape');
    await waitFor(async () => !(await d.popoverOpen('zoom')), 'the bubble to close');
  });

  await step('menus over a page: a click on a menu row in the same frame the menu opens goes to the row, and one beside the menu closes it; the page gets neither', async () => {
    // The page is a separate compositor surface: without the clip on `.tab-panel webview`
    // (content.css) Chromium routes a click by the last frame drawn, in which the menu is not yet there.
    const guest = await d.activeGuest();
    await guest.evaluate(() => {
      window.__under = [];
      window.__underListener = (event) => window.__under.push(event.type);
      for (const type of ['mousedown', 'mouseup', 'click']) window.addEventListener(type, window.__underListener, true);
    });
    const point = await contentPoint();
    // The page does get clicks at this spot while nothing is over it.
    await ui.mouse.click(point.x, point.y);
    await waitFor(() => guest.evaluate(() => window.__under.includes('click')), 'the page to receive a click while no menu is open');
    /** Open a menu over the page, anchored so that its first row is under `point`. Synchronous: nothing has been drawn when this returns. */
    const openProbe = () => ui.evaluate((at) => {
      window.__probePicked = 0;
      window.NB.menu.open({
        id: 'probe-menu',
        label: 'Probe',
        anchor: { left: at.x - 40, right: at.x + 160, top: at.y - 30, bottom: at.y - 30 },
        items: [{ label: 'Probe row', action: () => { window.__probePicked += 1; } }, { label: 'Other row', action: () => {} }]
      });
      const row = document.querySelector('.popover[data-popover="probe-menu"] .menu-row').getBoundingClientRect();
      return { left: row.left, right: row.right, top: row.top, bottom: row.bottom };
    }, point);
    const underPage = async () => {
      await sleep(60);
      return guest.evaluate(() => window.__under.splice(0));
    };
    await underPage();
    const rounds = 20;
    const onRow = [];
    const beside = [];
    let picked = 0;
    let dismissed = 0;
    for (let round = 0; round < rounds; round += 1) {
      await ui.mouse.move(point.x, point.y);
      // on the row
      const row = await openProbe();
      await ui.mouse.down();
      await ui.mouse.up();
      assert(row.left < point.x && point.x < row.right && row.top < point.y && point.y < row.bottom, 'the click was aimed at the first row', { row, point });
      await waitFor(async () => !(await d.popoverOpen('probe-menu')), 'the menu to close (round ' + (round + 1) + ')', { timeout: 2000 }).catch(() => {});
      if (await ui.evaluate(() => window.__probePicked) === 1) picked += 1;
      if (await d.popoverOpen('probe-menu')) await ui.evaluate(() => window.NB.pop.close('silent'));
      onRow.push(...await underPage());
      // beside the menu, still over the page
      await ui.mouse.move(point.x - 200, point.y);
      await openProbe();
      await ui.mouse.down();
      await ui.mouse.up();
      await waitFor(async () => !(await d.popoverOpen('probe-menu')), 'the menu to be dismissed (round ' + (round + 1) + ')', { timeout: 2000 }).catch(() => {});
      if (await d.popoverOpen('probe-menu')) await ui.evaluate(() => window.NB.pop.close('silent'));
      else if (await ui.evaluate(() => window.__probePicked) === 0) dismissed += 1;
      beside.push(...await underPage());
    }
    await guest.evaluate(() => {
      for (const type of ['mousedown', 'mouseup', 'click']) window.removeEventListener(type, window.__underListener, true);
    });
    assertEqual(picked + '/' + rounds, rounds + '/' + rounds, 'clicks that activated the row');
    assertEqual(dismissed + '/' + rounds, rounds + '/' + rounds, 'clicks beside the menu that closed it');
    assertEqual(onRow.join(), '', 'mouse events that reached the page from the clicks on the row');
    // The press closes the menu, so the release finds the page uncovered, as it does when the menu has been open for a while.
    assertEqual(beside.filter((type) => type !== 'mouseup').join(), '', 'presses and clicks that reached the page from the clicks beside the menu');
  });

  /* ======================================================================
   * 11. Downloads + known issue (a) for the auto-opened popover
   * ==================================================================== */
  await step('downloads: a download completes and shows in the popover and on nimbus://downloads/', async () => {
    await d.go(base + '/');
    const guest = await d.activeGuest();
    await guest.locator('#link-download').click();
    const file = path.join(downloadDir, 'nimbus-e2e-report.txt');
    const done = await waitFor(async () => {
      const list = await ui.evaluate(() => window.nimbus.downloads.list());
      return list.find((item) => item.filename === 'nimbus-e2e-report.txt' && item.state === 'completed') || null;
    }, 'the download to complete');
    assertEqual(done.path, file, 'saved path');
    assertEqual(done.total, 4096, 'reported size');
    assertEqual(done.received, 4096, 'received bytes');
    assert(fs.existsSync(file) && fs.statSync(file).size === 4096, 'the file is on disk with the right size');
    assertEqual((await d.activeTab()).url, base + '/', 'the tab stays on the page that started the download');

    // popover (opened with the toolbar button)
    if (await ui.evaluate(() => !!window.NB.pop.current)) {
      await ui.evaluate(() => window.NB.pop.close('silent'));
    }
    await ui.locator('#btn-downloads').click();
    await waitFor(() => d.popoverOpen('downloads'), 'the downloads popover');
    const item = await ui.evaluate(() => {
      const row = document.querySelector('.dl-popover .dl-item');
      return row ? { name: row.querySelector('.dl-name').textContent, title: row.querySelector('.dl-name').title, status: row.querySelector('.dl-status').textContent, buttons: Array.from(row.querySelectorAll('button')).map((b) => b.getAttribute('aria-label')) } : null;
    });
    assert(item, 'a row in the popover');
    assert(item.name === 'nimbus-e2e-report.txt' || item.title === 'nimbus-e2e-report.txt', 'row shows the file name', item);
    assertEqual(item.status, '4 KB · Done', 'status line');
    assert(item.buttons.indexOf('Show in folder') !== -1, 'completed rows offer "Show in folder"', item.buttons);
    assertEqual(await ui.locator('#btn-downloads').getAttribute('aria-expanded'), 'true', 'button is marked open');

    // "Show all" -> nimbus://downloads/
    await ui.locator('.dl-popover .dl-header button').click();
    const page = await d.waitForActive('nimbus://downloads/');
    assertEqual(await page.evaluate(() => typeof window.NimbusMockPage), 'undefined', 'downloads page uses the real API');
    const rows = await waitFor(() => page.evaluate(() => {
      const list = Array.from(document.querySelectorAll('.dl-row')).map((row) => ({ name: (row.querySelector('.dl-name') || {}).textContent, title: (row.querySelector('.dl-name') || {}).title, host: row.querySelector('.dl-host').textContent, status: row.querySelector('.dl-status').textContent, actions: Array.from(row.querySelectorAll('.dl-actions button')).map((b) => b.textContent.trim() || b.getAttribute('title')) }));
      return list.length ? list : null;
    }), 'rows on the downloads page');
    assertEqual(rows.length, 1, 'one download row (the mock would show more)');
    assert(rows[0].name === 'nimbus-e2e-report.txt' || rows[0].title === 'nimbus-e2e-report.txt', 'row file name', rows[0]);
    assertEqual(rows[0].host, hostLabel, 'row source host');
    assert(/^4 KB · Done · \d{1,2}:\d{2}/.test(rows[0].status), 'row status line with the time', rows[0].status);
    assertEqual(JSON.stringify(rows[0].actions), JSON.stringify(['Open', 'Show in folder', 'Remove from list']), 'row actions');
  });

  await step('downloads: the auto-opened popover shows progress and closes on a click inside the already-focused page', async () => {
    const home = (await d.tabs()).find((t) => t.url === base + '/');
    await ui.evaluate((id) => window.NB.tabs.activate(id, { focus: 'page' }), home.id);
    const guest = await d.waitForActive(base + '/');
    await guest.locator('#link-slow').click();
    await waitFor(() => d.popoverOpen('downloads'), 'the popover to open by itself when a download starts');
    assertEqual(await ui.evaluate(() => window.NB.pop.current.mode), 'passive', 'auto-opened popover is passive');
    const progress = await waitFor(() => ui.evaluate(() => {
      const row = document.querySelector('.dl-popover .dl-item');
      if (!row) return null;
      const status = row.querySelector('.dl-status').textContent;
      return /^32 KB of 64 KB/.test(status) ? { status, bar: !row.querySelector('.dl-bar').hidden, buttons: Array.from(row.querySelectorAll('button')).map((b) => b.getAttribute('aria-label')) } : null;
    }), 'a progress line for the running download');
    assert(/^32 KB of 64 KB/.test(progress.status), 'progress status line', progress.status);
    assert(progress.bar, 'progress bar is shown');
    assertEqual(JSON.stringify(progress.buttons), JSON.stringify(['Pause', 'Cancel']), 'buttons while progressing');
    await waitFor(async () => (await ui.locator('#btn-downloads').getAttribute('aria-label')) === 'Downloads, 1 in progress, 50%', 'the toolbar button to report "1 in progress, 50%"');

    // Known issue (a): the page already has focus; a click in it must close the popover at once.
    await ui.evaluate(() => window.NB.tabs.focusPage());
    await waitFor(() => ui.evaluate(() => document.activeElement && document.activeElement.tagName === 'WEBVIEW'), 'the webview to hold focus');
    assert(await d.popoverOpen('downloads'), 'the popover is still open before the click');
    const point = await contentPoint();
    const clicked = Date.now();
    await ui.mouse.click(point.x, point.y);
    await waitFor(async () => !(await d.popoverOpen('downloads')), 'the popover to close after the click', { timeout: 1500, interval: 20 });
    assert(Date.now() - clicked < 2500, 'closed by the click, not by the 5 s timer');

    // let the download finish
    server.releaseSlow();
    const done = await waitFor(async () => {
      const list = await ui.evaluate(() => window.nimbus.downloads.list());
      return list.find((item) => item.filename === 'nimbus-slow-archive.bin' && item.state === 'completed') || null;
    }, 'the slow download to complete');
    assertEqual(fs.statSync(done.path).size, 65536, 'slow download size on disk');
    assertEqual((await ui.evaluate(() => window.nimbus.downloads.list())).length, 2, 'two downloads in the list, newest first');
    assertEqual((await ui.evaluate(() => window.nimbus.downloads.list()))[0].filename, 'nimbus-slow-archive.bin', 'newest first');
    // the downloads page updated in place
    const dlTab = (await d.tabs()).find((t) => t.url === 'nimbus://downloads/');
    await ui.evaluate((id) => window.NB.tabs.activate(id), dlTab.id);
    const page = await d.waitForActive('nimbus://downloads/');
    await waitFor(() => page.evaluate(() => document.querySelectorAll('.dl-row').length === 2), 'the downloads page to list both files');
  });

  /* ======================================================================
   * 12. Settings: every control round-trips; live theming
   * ==================================================================== */
  await step('settings: every control round-trips to the store', async () => {
    await d.menuCommand('Settings');
    const page = await d.waitForActive('nimbus://settings/');
    settingsGuest = page;
    const stored = async (key, value) => waitFor(async () => (await d.settings())[key] === value, 'settings.' + key + ' === ' + JSON.stringify(value) + ' in the store', { timeout: 4000 });
    const radio = async (name, value) => {
      await page.locator('label:has(input[name="' + name + '"][value="' + value + '"])').click();
      await stored(name, value);
      assertEqual(await page.evaluate((args) => document.querySelector('input[name="' + args[0] + '"]:checked').value, [name, value]), value, name + ' radio shows ' + value);
    };
    const toggle = async (key) => {
      const before = (await d.settings())[key];
      const button = page.locator('.switch[data-setting="' + key + '"]');
      assertEqual(await button.getAttribute('aria-checked'), String(before), key + ' switch shows the stored value');
      await button.click();
      await stored(key, !before);
      await waitFor(async () => (await button.getAttribute('aria-checked')) === String(!before), key + ' switch to flip');
      await button.click();
      await stored(key, before);
      await waitFor(async () => (await button.getAttribute('aria-checked')) === String(before), key + ' switch to flip back');
    };

    // Appearance
    for (const value of ['light', 'dark', 'system']) await radio('theme', value);
    for (const value of ['sky', 'storm', 'dawn', 'ember', 'moss', 'rain']) await radio('accent', value);
    for (const value of ['compact', 'comfortable']) await radio('density', value);
    await toggle('showBookmarksBar');
    await toggle('showHomeButton');

    // Search
    for (const value of ['duckduckgo', 'wikipedia', 'local']) {
      await page.locator('#search-engine').selectOption(value);
      await stored('searchEngine', value);
    }

    // On startup
    for (const value of ['restore', 'page', 'newtab']) await radio('startup', value);
    await radio('startup', 'page');
    assertEqual(await visible(page, '#startup-url'), true, 'the startup address field shows for "Open a specific page"');
    await page.locator('#startup-url').fill('not a url');
    await page.locator('#startup-url').press('Enter');
    await waitFor(() => visible(page, '#startup-url-error'), 'the invalid-address message');
    assertEqual((await d.settings()).startupUrl, '', 'an invalid address is not saved');
    await page.locator('#startup-url').fill('127.0.0.1:' + server.port + '/second');
    await page.locator('#startup-url').press('Enter');
    await stored('startupUrl', base + '/second');
    assertEqual(await page.locator('#startup-url').inputValue(), base + '/second', 'the field shows the resolved address');
    assertEqual(await visible(page, '#startup-url-error'), false, 'the error clears');
    await page.locator('#startup-url').fill('');
    await page.locator('#startup-url').press('Enter');
    await stored('startupUrl', '');
    await radio('startup', 'newtab');
    assertEqual(await visible(page, '#startup-url'), false, 'the startup address field hides again');

    await page.locator('#home-url').fill(base + '/second');
    await page.locator('#home-url').blur();
    await stored('homeUrl', base + '/second');

    // Downloads
    const otherDir = tempDir('nimbus-e2e-other-');
    scratchDirs.push(otherDir);
    await app.evaluate(({ dialog }, dir) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] }); }, otherDir);
    await page.locator('#change-download-path').click();
    await stored('downloadPath', otherDir);
    await app.evaluate(({ dialog }) => { dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] }); });
    await page.locator('#change-download-path').click();
    await sleep(300);
    assertEqual((await d.settings()).downloadPath, otherDir, 'cancelling the folder dialog changes nothing');
    await app.evaluate(({ dialog }, dir) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] }); }, downloadDir);
    await waitFor(async () => !(await page.locator('#change-download-path').isDisabled()), 'the Change… button to be enabled again');
    await page.locator('#change-download-path').click();
    await stored('downloadPath', downloadDir);
    await toggle('askWhereToSave');

    // Privacy
    await toggle('doNotTrack');
    await toggle('blockThirdPartyCookies');
    await toggle('searchSuggestions');

    // The store wrote settings.json, and a reload paints every control from it.
    await waitFor(() => {
      try {
        const disk = JSON.parse(fs.readFileSync(path.join(profileDir, 'settings.json'), 'utf8'));
        const data = disk.data || disk;
        return data.homeUrl === base + '/second' && data.searchEngine === 'local' && data.downloadPath === downloadDir;
      } catch (err) {
        return false;
      }
    }, 'settings.json on disk to hold the new values', { timeout: 6000 });
    await d.menuCommand('Reload');
    await sleep(300);
    const reloaded = await d.waitForActive('nimbus://settings/');
    const painted = await waitFor(() => reloaded.evaluate(() => {
      const checked = (name) => (document.querySelector('input[name="' + name + '"]:checked') || {}).value;
      const sw = (key) => document.querySelector('.switch[data-setting="' + key + '"]').getAttribute('aria-checked');
      const select = document.getElementById('search-engine');
      if (select.options.length < 7) return null;
      return {
        theme: checked('theme'), accent: checked('accent'), density: checked('density'), startup: checked('startup'),
        showBookmarksBar: sw('showBookmarksBar'), showHomeButton: sw('showHomeButton'), askWhereToSave: sw('askWhereToSave'),
        doNotTrack: sw('doNotTrack'), blockThirdPartyCookies: sw('blockThirdPartyCookies'), searchSuggestions: sw('searchSuggestions'),
        searchEngine: select.value, homeUrl: document.getElementById('home-url').value, downloadPath: document.getElementById('download-path').title
      };
    }), 'the reloaded settings page');
    assertEqual(JSON.stringify(painted), JSON.stringify({
      theme: 'system', accent: 'rain', density: 'comfortable', startup: 'newtab',
      showBookmarksBar: 'true', showHomeButton: 'false', askWhereToSave: 'false',
      doNotTrack: 'false', blockThirdPartyCookies: 'false', searchSuggestions: 'true',
      searchEngine: 'local', homeUrl: base + '/second', downloadPath: downloadDir
    }), 'controls after reload');
    settingsGuest = reloaded;
  });

  await step('settings: Do Not Track and the home button take effect in the browser', async () => {
    const page = settingsGuest;
    await page.locator('.switch[data-setting="doNotTrack"]').click();
    await waitFor(async () => (await d.settings()).doNotTrack === true, 'doNotTrack on');
    await page.locator('.switch[data-setting="showHomeButton"]').click();
    await waitFor(() => visible(ui, '#btn-home'), 'the home button to appear in the toolbar');
    const home = (await d.tabs()).find((t) => t.url === base + '/');
    await ui.evaluate((id) => window.NB.tabs.activate(id), home.id);
    await d.waitForActive(base + '/');
    const mark = server.requests.length;
    await ui.locator('#btn-home').click();
    await d.waitForActive(base + '/second');
    const request = server.requests.slice(mark).find((r) => r.path === '/second');
    assert(request, 'the home button loads the configured home page');
    assertEqual(request.dnt, '1', 'DNT header on the request');
    await ui.locator('#btn-back').click();
    await d.waitForActive(base + '/');
    const tab = (await d.tabs()).find((t) => t.url === 'nimbus://settings/');
    await ui.evaluate((id) => window.NB.tabs.activate(id), tab.id);
    await d.waitForActive('nimbus://settings/');
    await page.locator('.switch[data-setting="doNotTrack"]').click();
    await page.locator('.switch[data-setting="showHomeButton"]').click();
    await waitFor(async () => { const s = await d.settings(); return !s.doNotTrack && !s.showHomeButton; }, 'both switches off again');
    await waitFor(async () => !(await visible(ui, '#btn-home')), 'the home button to hide');
    await page.locator('#home-url').fill('');
    await page.locator('#home-url').blur();
    await waitFor(async () => (await d.settings()).homeUrl === '', 'homeUrl cleared');
  });

  await step('privacy: third-party cookies are neither sent nor stored, DNT and Sec-GPC go out with every request, and a web page cannot load anything from nimbus://', async () => {
    await ui.evaluate(() => window.NB.commands.run('new-tab'));
    await d.waitForActive('nimbus://newtab/');
    await checkPrivacy({ ui, go: (url) => d.go(url), port: server.port, log: server.privacyLog, problems, label: 'normal window' });
    await ui.evaluate(() => window.NB.commands.run('close-tab'));
    const tab = (await d.tabs()).find((t) => t.url === 'nimbus://settings/');
    await ui.evaluate((id) => window.NB.tabs.activate(id), tab.id);
    await d.waitForActive('nimbus://settings/');
  });

  await step('settings: theme, accent, density and the bookmarks bar apply live to the browser UI and to open internal pages', async () => {
    // open pages: settings (active), bookmarks, history, downloads
    const page = settingsGuest;
    const others = d.guests().filter((guest) => /^nimbus:\/\/(history|bookmarks|downloads)\//.test(guest.url()));
    assert(others.length >= 3, 'history, bookmarks and downloads pages are open in other tabs', others.map((g) => g.url()));
    const everyone = [ui, page].concat(others);
    const before = await Promise.all(everyone.map(themeOf));
    for (const state of before) assertEqual(state.theme, 'system', 'theme attribute before the change');
    const titleBarBefore = await ui.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--titlebar-color').trim());

    // dark
    await page.locator('label:has(input[name="theme"][value="dark"])').click();
    await waitFor(async () => (await Promise.all(everyone.map(themeOf))).every((s) => s.theme === 'dark'), 'data-theme="dark" on the browser UI and on every open internal page');
    const dark = await Promise.all(everyone.map(themeOf));
    dark.forEach((state, index) => {
      assert(luminance(state.background) < 0.05, 'dark background on ' + everyone[index].url(), state.background);
      assert(luminance(before[index].background) > 0.5, 'it was light before on ' + everyone[index].url(), before[index].background);
    });
    const readChrome = () => ui.evaluate(() => ({
      chrome: getComputedStyle(document.getElementById('chrome')).backgroundColor,
      text: getComputedStyle(document.querySelector('.tab[aria-selected="true"] .tab-title')).color,
      titleBar: getComputedStyle(document.documentElement).getPropertyValue('--titlebar-color').trim()
    }));
    // colours cross-fade for a few frames (--dur-instant)
    await waitFor(async () => { const c = await readChrome(); return luminance(c.chrome) < 0.05 && luminance(c.text) > 0.6; }, 'dark chrome with light tab text', { timeout: 3000 });
    const chromeDark = await readChrome();
    assert(chromeDark.titleBar && chromeDark.titleBar !== titleBarBefore, 'title bar colour token changed', [titleBarBefore, chromeDark.titleBar]);
    const nativeDark = await app.evaluate(({ nativeTheme, BrowserWindow }) => ({ source: nativeTheme.themeSource, background: BrowserWindow.getAllWindows()[0].getBackgroundColor() }));
    assertEqual(nativeDark.source, 'dark', 'nativeTheme follows the setting');
    assertEqual(nativeDark.background.toLowerCase(), chromeDark.titleBar.toLowerCase(), 'the window background follows the title bar colour');

    // accent
    await page.locator('label.swatch[data-accent="ember"]').click();
    await waitFor(async () => (await Promise.all(everyone.map(themeOf))).every((s) => s.accent === 'ember'), 'data-accent="ember" everywhere');
    const ember = await Promise.all(everyone.map(themeOf));
    ember.forEach((state, index) => assert(state.accentColor && state.accentColor !== dark[index].accentColor, '--accent changed on ' + everyone[index].url(), [dark[index].accentColor, state.accentColor]));
    const keel = await ui.evaluate(() => getComputedStyle(document.querySelector('.tab[aria-selected="true"]'), '::after').backgroundColor);
    const accentRgb = await ui.evaluate(() => { const probe = document.createElement('div'); probe.style.color = 'var(--accent)'; document.body.appendChild(probe); const value = getComputedStyle(probe).color; probe.remove(); return value; });
    assertEqual(keel, accentRgb, 'the active tab keel uses the new accent');

    // density
    const heightBefore = await ui.evaluate(() => document.getElementById('tabstrip').getBoundingClientRect().height + '/' + document.getElementById('toolbar').getBoundingClientRect().height);
    assertEqual(heightBefore, '40/44', 'comfortable tab strip / toolbar heights');
    await page.locator('label:has(input[name="density"][value="compact"])').click();
    await waitFor(async () => (await Promise.all(everyone.map(themeOf))).every((s) => s.density === 'compact'), 'data-density="compact" everywhere');
    await waitFor(() => ui.evaluate(() => document.getElementById('tabstrip').getBoundingClientRect().height + '/' + document.getElementById('toolbar').getBoundingClientRect().height + '/' + document.getElementById('bookmarks-bar').getBoundingClientRect().height === '34/38/28'), 'compact chrome heights 34 / 38 / 28');
    const rowHeight = await others[0].evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--list-row-h').trim());
    assertEqual(rowHeight, '36px', 'compact list rows on internal pages');

    // bookmarks bar
    assertEqual(await visible(ui, '#bookmarks-bar'), true, 'bookmarks bar is showing');
    const contentTop = await ui.evaluate(() => document.getElementById('content').getBoundingClientRect().top);
    await page.locator('.switch[data-setting="showBookmarksBar"]').click();
    await waitFor(async () => !(await visible(ui, '#bookmarks-bar')), 'the bookmarks bar to hide');
    assertEqual(await ui.evaluate(() => document.getElementById('content').getBoundingClientRect().top), contentTop - 28, 'the page area grows by the bar height');
    await d.menuCommand('Show bookmarks bar');
    await waitFor(() => visible(ui, '#bookmarks-bar'), 'the toggle-bookmarks-bar command to bring the bar back');
    await waitFor(async () => (await page.locator('.switch[data-setting="showBookmarksBar"]').getAttribute('aria-checked')) === 'true', 'the settings switch to follow the command');

    // back to the defaults used by the rest of the run
    await page.locator('label:has(input[name="density"][value="comfortable"])').click();
    await page.locator('label.swatch[data-accent="rain"]').click();
    await page.locator('label:has(input[name="theme"][value="light"])').click();
    await waitFor(async () => (await Promise.all(everyone.map(themeOf))).every((s) => s.theme === 'light' && s.accent === 'rain' && s.density === 'comfortable'), 'light / rain / comfortable everywhere');
    const light = await Promise.all(everyone.map(themeOf));
    light.forEach((state, index) => assert(luminance(state.background) > 0.5, 'light background again on ' + everyone[index].url(), state.background));
  });

  /* ======================================================================
   * 13. Clear browsing data
   * ==================================================================== */
  await step('settings: "Clear browsing data" really clears history', async () => {
    const page = settingsGuest;
    const before = await ui.evaluate(() => window.nimbus.history.search({ limit: 200 }));
    assert(before.length >= 5, 'there is history to clear', before.length);
    await page.locator('#clear-data').click();
    await waitFor(() => page.evaluate(() => !!document.querySelector('dialog[open]')), 'the clear-data dialog');
    assertEqual(await text(page, 'dialog .dialog-title'), 'Clear browsing data', 'dialog title');
    const boxes = await page.evaluate(() => Array.from(document.querySelectorAll('dialog input[type="checkbox"]')).map((box) => box.name + ':' + box.checked));
    assertEqual(JSON.stringify(boxes), JSON.stringify(['history:true', 'cookies:false', 'cache:true', 'downloads:false', 'passwords:false']), 'default checkboxes');
    await page.locator('dialog select[name="range"]').selectOption('0');
    await page.locator('dialog button[type="submit"]').click();
    await waitFor(() => page.evaluate(() => !document.querySelector('dialog[open]')), 'the dialog to close');
    await waitFor(async () => /Browsing data cleared/.test((await text(page, '.toast')) || ''), 'the "Browsing data cleared" toast');
    const after = await ui.evaluate(() => window.nimbus.history.search({ limit: 200 }));
    assertEqual(after.length, 0, 'history entries left in the store');
    assertEqual((await ui.evaluate(() => window.nimbus.downloads.list())).length, 2, 'the download list was not ticked and is untouched');
    assertEqual((await ui.evaluate(() => window.nimbus.bookmarks.list())).length, 4, 'bookmarks are untouched');
    // the open history page shows its empty state
    const tab = (await d.tabs()).find((t) => t.url === 'nimbus://history/');
    await ui.evaluate((id) => window.NB.tabs.activate(id), tab.id);
    const history = await d.waitForActive('nimbus://history/');
    await waitFor(() => history.evaluate(() => document.querySelectorAll('.history-row').length === 0 && /No history yet/.test(document.getElementById('state').textContent)), 'the history page to show "No history yet"');
    // and the address bar no longer suggests the cleared pages
    assertEqual((await ui.evaluate(() => window.nimbus.history.suggest('second', 8))).length, 0, 'history suggestions after clearing');
  });

  /* ======================================================================
   * 14. New tab tiles
   * ==================================================================== */
  await step('new tab: shortcut tiles can be added and edited, and persist', async () => {
    await ui.locator('#new-tab-btn').click();
    const page = await d.waitForActive('nimbus://newtab/');
    await page.locator('#nt-add').click();
    await waitFor(() => page.evaluate(() => !!document.querySelector('dialog[open]')), 'the "Add shortcut" dialog');
    assertEqual(await text(page, 'dialog .dialog-title'), 'Add shortcut', 'dialog title');
    await page.locator('dialog input[name="title"]').fill('Weather desk');
    await page.locator('dialog input[name="url"]').fill('not valid at all');
    await page.locator('dialog button[type="submit"]').click();
    await waitFor(() => page.evaluate(() => /Enter a valid address, like example\.com\./.test(document.querySelector('dialog').textContent) && !!document.querySelector('dialog[open]')), 'address validation');
    await page.locator('dialog input[name="url"]').fill('127.0.0.1:' + server.port + '/site/weather-desk');
    await page.locator('dialog button[type="submit"]').click();
    await waitFor(() => page.evaluate(() => document.querySelectorAll('.nt-tile').length === 2), 'the new tile');
    const tile = await page.evaluate(() => { const link = document.querySelector('.nt-tile a.nt-tile-link'); return { title: link.querySelector('.nt-tile-title').textContent, href: link.getAttribute('href') }; });
    assertEqual(tile.title, 'Weather desk', 'tile title');
    assertEqual(tile.href, base + '/site/weather-desk', 'tile address (resolved)');
    let saved = await page.evaluate(() => window.nimbusPage.shortcuts.list());
    assert(saved.length === 1 && saved[0].kind === 'pinned' && saved[0].url === base + '/site/weather-desk', 'the tile is in the store', saved);

    // edit through the tile menu
    await page.locator('.nt-tile').first().hover();
    await page.locator('.nt-tile .nt-tile-more').first().click();
    await page.getByRole('menuitem', { name: 'Edit…' }).click();
    await waitFor(() => page.evaluate(() => !!document.querySelector('dialog[open]')), 'the "Edit shortcut" dialog');
    assertEqual(await text(page, 'dialog .dialog-title'), 'Edit shortcut', 'dialog title');
    assertEqual(await page.locator('dialog input[name="title"]').inputValue(), 'Weather desk', 'name is prefilled');
    await page.locator('dialog input[name="title"]').fill('Forecast office');
    await page.locator('dialog input[name="title"]').press('Enter');
    await waitFor(async () => (await text(page, '.nt-tile .nt-tile-title')) === 'Forecast office', 'the renamed tile');
    saved = await page.evaluate(() => window.nimbusPage.shortcuts.list());
    assertEqual(saved[0].title, 'Forecast office', 'the new name is in the store');
    await waitFor(() => {
      try {
        return /Forecast office/.test(fs.readFileSync(path.join(profileDir, 'shortcuts.json'), 'utf8'));
      } catch (err) {
        return false;
      }
    }, 'shortcuts.json on disk', { timeout: 6000 });

    // a fresh new tab page shows the stored tile, and the tile navigates
    await d.menuCommand('Reload');
    await sleep(300);
    const again = await d.waitForActive('nimbus://newtab/');
    await waitFor(async () => (await text(again, '.nt-tile .nt-tile-title')) === 'Forecast office', 'the tile after reloading the page');
    await again.locator('.nt-tile a.nt-tile-link').first().click();
    const site = await d.waitForActive(base + '/site/weather-desk');
    assertEqual(await site.title(), 'Weather Desk', 'the tile opened its page');
    // recent bookmarks from the store are on the page too
    await ui.locator('#btn-back').click();
    const back = await d.waitForActive('nimbus://newtab/');
    const chips = await waitFor(() => back.evaluate(() => { const list = Array.from(document.querySelectorAll('#nt-chips .nt-chip-title')).map((n) => n.textContent); return list.length ? list : null; }), 'recent bookmark chips');
    assertEqual(JSON.stringify(chips.slice().sort()), JSON.stringify(['Nimbus Test Home', 'Second Page']), 'recent bookmarks');
    await d.menuCommand('Close tab');
  });

  /* ======================================================================
   * 15. Private window
   * ==================================================================== */
  await step('private window: distinct treatment, its own session, and no history', async () => {
    const historyBefore = (await ui.evaluate(() => window.nimbus.history.search({ limit: 200 }))).length;
    // real UI: app menu -> "New private window"
    const pui = await d.openPrivateWindow();
    const chrome = await pui.evaluate(() => ({
      isPrivate: window.nimbus.win.isPrivate,
      partition: window.nimbus.bootstrap.partition,
      attr: document.documentElement.getAttribute('data-private'),
      badgeHidden: document.getElementById('private-badge').hidden,
      badge: document.getElementById('private-badge').textContent.trim(),
      badgeLabel: document.getElementById('private-badge').getAttribute('aria-label'),
      placeholder: document.getElementById('omnibox-input').placeholder,
      chrome: getComputedStyle(document.getElementById('chrome')).backgroundColor,
      titleBar: getComputedStyle(document.documentElement).getPropertyValue('--titlebar-color').trim()
    }));
    assertEqual(chrome.isPrivate, true, 'nimbus.win.isPrivate');
    assert(/^nimbus-private-\d+$/.test(chrome.partition), 'private partition', chrome.partition);
    assertEqual(chrome.attr, 'true', 'data-private on the browser UI');
    assertEqual(chrome.badgeHidden, false, 'the Private badge is shown');
    assertEqual(chrome.badge, 'Private', 'badge text');
    assertEqual(chrome.badgeLabel, 'Private window', 'badge accessible name');
    assertEqual(chrome.placeholder, 'Search privately or enter address', 'omnibox placeholder');
    const normalChrome = await ui.evaluate(() => getComputedStyle(document.getElementById('chrome')).backgroundColor);
    assert(chrome.chrome !== normalChrome && luminance(chrome.chrome) < 0.05, 'the private chrome is the dark plum, unlike the normal window', [chrome.chrome, normalChrome]);
    assertEqual(chrome.titleBar.toLowerCase(), '#1c1530', 'private title bar colour');
    assertEqual(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), 2, 'two windows');

    const pd = makeDriver(app, pui);
    const page = await pd.waitForActive('nimbus://newtab/', pui);
    const newtab = await page.evaluate(() => ({
      isPrivate: window.nimbusPage.isPrivate,
      attr: document.documentElement.getAttribute('data-private'),
      title: document.title,
      heading: document.getElementById('nt-private-title').textContent,
      headingShown: !document.getElementById('nt-private').hidden,
      clockHidden: document.getElementById('nt-clock').hidden,
      tilesHidden: document.getElementById('nt-shortcuts').hidden,
      placeholder: document.getElementById('nt-search-input').placeholder,
      background: getComputedStyle(document.body).backgroundColor
    }));
    assertEqual(newtab.isPrivate, true, 'nimbusPage.isPrivate');
    assertEqual(newtab.attr, 'true', 'data-private on the page');
    assertEqual(newtab.title, 'Private tab', 'document title');
    assert(newtab.headingShown && newtab.heading === 'Private window', 'the "Private window" heading', newtab);
    assert(newtab.clockHidden && newtab.tilesHidden, 'no clock and no shortcuts in a private window', newtab);
    assertEqual(newtab.placeholder, 'Search privately', 'search placeholder');
    assert(luminance(newtab.background) < 0.05, 'the private page is dark', newtab.background);

    // browse in the private window
    const mark = server.requests.length;
    await pd.go(base + '/site/private-visit', pui);
    assert(server.requests.slice(mark).some((r) => r.path === '/site/private-visit'), 'the private window really loaded the page');
    await pd.go(base + '/second', pui);
    const guestPartition = await app.evaluate(({ webContents }) => webContents.getAllWebContents().filter((wc) => wc.getType() === 'webview' && /\/second$/.test(wc.getURL())).map((wc) => wc.session.isPersistent()));
    assert(guestPartition.length >= 1 && guestPartition.every((persistent) => persistent === false), 'the private tab runs in an in-memory session', guestPartition);
    await sleep(700);
    const history = await ui.evaluate(() => window.nimbus.history.search({ limit: 200 }));
    assertEqual(history.length, historyBefore, 'history size is unchanged by private browsing');
    assert(!history.some((entry) => /private-visit/.test(entry.url)), 'nothing from the private window is in history', history.map((e) => e.url));
    // the private window has the same protections
    await checkPrivacy({ ui: pui, go: (url) => pd.go(url, pui), port: server.port, log: server.privacyLog, problems, label: 'private window', tag: 'q' });
    await pd.go(base + '/second', pui);
    // its history page says so
    await pd.menuCommandIn('Show history', 'Second Page');
    const phistory = await pd.waitForActive('nimbus://history/', pui);
    assertEqual(await visible(phistory, '#private-banner'), true, 'the private banner on the history page');
    assert(/aren't added to history/.test(await text(phistory, '#private-banner')), 'banner copy');
    // its site icons come from main too (fetched through the window's in-memory session)
    const privateIcons = await waitFor(() => phistory.evaluate(() => {
      const list = Array.from(document.querySelectorAll('.history-row .favicon img'));
      return list.length && list.every((img) => img.complete && img.naturalWidth) ? list.map((img) => img.src.slice(0, 22)) : null;
    }), 'the icons of the history rows in the private window');
    assert(privateIcons.every((src) => src === 'data:image/png;base64,'), 'history row icon sources in the private window', privateIcons);
    // no session is saved from a private window
    await sleep(1200);
    let sessionOnDisk = '';
    try { sessionOnDisk = fs.readFileSync(path.join(profileDir, 'session.json'), 'utf8'); } catch (err) { sessionOnDisk = ''; }
    assert(!/private-visit/.test(sessionOnDisk), 'the private tabs are not in session.json');

    await pui.evaluate(() => window.nimbus.win.close());
    await waitFor(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length === 1), 'the private window to close');
    await ui.bringToFront().catch(() => {});
  });

  /* ======================================================================
   * 16. Error page + known issue (b)
   * ==================================================================== */
  await step('error page: a refused connection shows the failed URL; Retry works once the server is up', async () => {
    await session.drainMainErrors();
    const problemsBefore = problems.length;
    const port = await closedPort();
    const failing = 'http://127.0.0.1:' + port + '/site/late-riser';
    await ui.locator('#new-tab-btn').click();
    await d.waitForActive('nimbus://newtab/');
    await d.omnibox(failing);
    const page = await d.waitForActive(/^nimbus:\/\/error\/\?/);
    const info = await page.evaluate(() => ({
      mock: typeof window.NimbusMockPage,
      title: document.title,
      heading: document.getElementById('err-title').textContent,
      message: document.getElementById('err-message').textContent,
      host: document.getElementById('err-host').textContent,
      hostShown: !document.getElementById('err-host').hidden,
      retryShown: !document.getElementById('err-retry').hidden,
      retry: document.getElementById('err-retry-label').textContent,
      detail: document.getElementById('err-detail').textContent
    }));
    assertEqual(info.mock, 'undefined', 'error page uses the real API');
    assertEqual(info.heading, 'Can\'t connect to this site', 'heading for ERR_CONNECTION_REFUSED');
    assertEqual(info.message, 'The site might be down, or it refused the connection.', 'message');
    assert(info.hostShown && info.host === '127.0.0.1:' + port, 'the failed host is shown', info);
    assertEqual(info.title, '127.0.0.1:' + port, 'document title is the failed host');
    assert(info.retryShown && info.retry === 'Try again', 'the "Try again" button', info);
    assertEqual(info.detail, 'Error -102: ERR_CONNECTION_REFUSED', 'details');
    const bar = await ui.evaluate(() => ({
      display: document.getElementById('omnibox-display').textContent,
      tabTitle: window.NB.tabs.titleOf(window.NB.tabs.active()),
      starHidden: document.getElementById('btn-star').hidden,
      icon: window.NB.tabs.active().el.querySelector('.tab-icon').dataset.kind
    }));
    assertEqual(bar.display, '127.0.0.1:' + port + '/site/late-riser', 'the address bar shows the failed URL, not the error page URL');
    assertEqual(bar.tabTitle, '127.0.0.1:' + port, 'the tab title is the failed host');
    assertEqual(bar.starHidden, true, 'no star on an error page');
    assertEqual(bar.icon, 'alert', 'the tab shows the alert icon');
    await ui.locator('#omnibox').click();
    assertEqual(await ui.locator('#omnibox-input').inputValue(), failing, 'focusing the address bar shows the full failed URL');
    await d.key('Escape');
    await d.key('Escape');
    assert(!(await ui.evaluate(() => window.nimbus.history.search({ limit: 50 }))).some((entry) => entry.url.indexOf(':' + port + '/') !== -1), 'a failed load is not recorded in history');

    // Retry while it is still down: still the error page.
    await page.locator('#err-retry').click();
    await sleep(600);
    const still = await d.waitForActive(/^nimbus:\/\/error\/\?/);
    assertEqual(await text(still, '#err-title'), 'Can\'t connect to this site', 'still the error page while the server is down');

    // Bring the server up and retry.
    lateServer = await startServer(port);
    await still.locator('#err-retry').click();
    const loaded = await d.waitForActive(failing);
    assertEqual(await loaded.title(), 'Late Riser', 'the page loads after Retry');
    await waitFor(async () => (await d.activeTab()).title === 'Late Riser', 'the tab title after Retry');
    assertEqual(await ui.evaluate(() => document.getElementById('omnibox-display').textContent), '127.0.0.1:' + port + '/site/late-riser', 'address bar after Retry');
    assertEqual(await ui.evaluate(() => document.getElementById('btn-star').hidden), false, 'the star is back');
    assertEqual(await ui.evaluate(() => window.NB.tabs.active().el.querySelector('.tab-icon').dataset.kind), 'img', 'the tab shows the site favicon again');
    // Back from the recovered page returns to the new tab page, not to an error entry.
    await ui.locator('#btn-back').click();
    await d.waitForActive('nimbus://newtab/');
    assertEqual(await ui.evaluate(() => document.getElementById('btn-back').disabled), true, 'no error entry is left behind the new tab page');
    await ui.locator('#btn-forward').click();
    await d.waitForActive(failing);
    // The toolbar Reload on a live page keeps it.
    await d.menuCommand('Reload');
    await sleep(300);
    const reloaded = await d.waitForActive(failing);
    assertEqual(await reloaded.title(), 'Late Riser', 'Reload keeps the recovered page');
    await d.menuCommand('Close tab');

    // Known issue (b): none of this may log from Electron's guest-view handler.
    await session.drainMainErrors();
    const noise = problems.slice(problemsBefore).filter((p) => /GUEST_VIEW_MANAGER_CALL|Failed to load URL|ERR_ABORTED|ERR_CONNECTION_REFUSED/.test(p.text));
    assertEqual(noise.length, 0, 'main-process errors logged for failed or superseded loads: ' + JSON.stringify(noise.map((p) => p.text.split('\n')[0])));
  });

  /* ======================================================================
   * 16b. Tab overflow
   * ==================================================================== */
  await step('tabs: many tabs overflow into a scrolling strip; the active tab stays in view, also when the window narrows', async () => {
    const before = (await d.tabs()).length;
    for (let i = before; i < 24; i += 1) await ui.locator('#new-tab-btn').click();
    await waitFor(async () => (await d.tabs()).length === 24, '24 tabs');
    await waitFor(() => ui.evaluate(() => document.getElementById('tabstrip').getAttribute('data-overflow') === 'true'), 'the strip to report overflow');
    const inView = () => ui.evaluate(() => {
      const strip = document.getElementById('tabs').getBoundingClientRect();
      const tab = window.NB.tabs.active().el.getBoundingClientRect();
      const controls = document.getElementById('tabstrip').getBoundingClientRect();
      return {
        visible: tab.left >= strip.left - 0.5 && tab.right <= strip.right + 0.5,
        width: Math.round(tab.width),
        allTabsShown: !document.getElementById('all-tabs-btn').hidden,
        newTabInside: document.getElementById('new-tab-btn').getBoundingClientRect().right <= controls.right,
        dragWidth: Math.round(document.getElementById('tabstrip-drag').getBoundingClientRect().width),
        stripRight: Math.round(controls.right),
        windowWidth: window.innerWidth
      };
    });
    const wide = await waitFor(async () => { const state = await inView(); return state.visible ? state : null; }, 'the active (last) tab to be scrolled into view');
    assertEqual(wide.width, 76, 'tabs shrink to --tab-min-w and no further');
    assertEqual(await ui.evaluate(() => { const tab = window.NB.tabs.active().el; return tab.hasAttribute('data-narrow') + '/' + getComputedStyle(tab.querySelector('.tab-icon')).display + '/' + getComputedStyle(tab.querySelector('.tab-close')).display; }),
      'true/flex/flex', 'a narrow active tab keeps its icon next to its close button');
    assert(wide.allTabsShown, 'the "Show all tabs" button appears');
    assert(wide.newTabInside && wide.dragWidth >= 48, 'the new-tab button and a 48 px drag area stay inside the strip', wide);
    assert(wide.stripRight <= wide.windowWidth - 100, 'the strip stops short of the window controls', wide);
    // narrower window: the active tab must still be in view
    const size = await app.evaluate(({ BrowserWindow }) => { const win = BrowserWindow.getAllWindows()[0]; const s = win.getSize(); win.setSize(620, s[1]); return s; });
    await waitFor(() => ui.evaluate(() => window.innerWidth <= 620), 'the window to narrow');
    const narrow = await waitFor(async () => { const state = await inView(); return state.visible ? state : null; }, 'the active tab to stay in view after the window narrowed', { timeout: 4000 });
    assert(narrow.dragWidth >= 48 && narrow.newTabInside, 'drag area and new-tab button survive the narrow window', narrow);
    // the all-tabs menu lists every tab and switches to the one chosen
    await ui.locator('#all-tabs-btn').click();
    await waitFor(() => d.popoverOpen('all-tabs'), 'the all-tabs menu');
    assertEqual(await ui.evaluate(() => document.querySelectorAll('.menu [role="menuitemradio"]').length), 24, 'one menu row per tab');
    assertEqual(await ui.evaluate(() => document.querySelectorAll('.menu [role="menuitemradio"][aria-checked="true"]').length), 1, 'the current tab is checked');
    await ui.locator('.menu [role="menuitemradio"]').first().click();
    await waitFor(async () => (await d.tabs())[0].active, 'the first tab to be selected from the menu');
    await app.evaluate(({ BrowserWindow }, s) => BrowserWindow.getAllWindows()[0].setSize(s[0], s[1]), size);
    await waitFor(() => ui.evaluate((width) => window.innerWidth === width, size[0]), 'the window to return to its size');
    // close the extra tabs again
    for (const t of (await d.tabs()).slice(before)) await ui.evaluate((id) => window.NB.tabs.close(id, { silent: true }), t.id);
    await waitFor(async () => (await d.tabs()).length === before, 'the extra tabs to close');
    await waitFor(() => ui.evaluate(() => !document.getElementById('tabstrip').hasAttribute('data-overflow') && document.getElementById('all-tabs-btn').hidden), 'overflow state to clear');
  });

  /* ======================================================================
   * 17. Session restore
   * ==================================================================== */
  let expectedSession = null;
  await step('session: prepare tabs and choose "Continue where you left off"', async () => {
    const tab = (await d.tabs()).find((t) => t.url === 'nimbus://settings/');
    await ui.evaluate((id) => window.NB.tabs.activate(id), tab.id);
    const page = await d.waitForActive('nimbus://settings/');
    await page.locator('label:has(input[name="startup"][value="restore"])').click();
    await waitFor(async () => (await d.settings()).startup === 'restore', 'startup = restore');
    // close the internal pages that are not needed, keep a mixed set
    for (const t of await d.tabs()) {
      if (/^nimbus:\/\/(history|bookmarks|downloads)\//.test(t.url)) {
        await ui.evaluate((id) => window.NB.tabs.close(id), t.id);
      }
    }
    await waitFor(async () => !(await d.tabs()).some((t) => /^nimbus:\/\/(history|bookmarks|downloads)\//.test(t.url)), 'the extra internal pages to close');
    await ui.locator('#new-tab-btn').click();
    await d.go(base + '/long');
    await ui.locator('#new-tab-btn').click();
    await d.go(base + '/second');
    // pin the home tab and make "Long Read" the active tab
    const home = (await d.tabs()).find((t) => t.url === base + '/');
    await ui.evaluate((id) => window.NB.tabs.activate(id), home.id);
    await d.menuCommand('Pin tab');
    await waitFor(async () => (await d.tabs())[0].pinned, 'the home tab to be pinned');
    const long = (await d.tabs()).find((t) => t.url === base + '/long');
    await ui.locator('#tab-' + long.id).click();
    await d.waitForActive(base + '/long');
    const list = await d.tabs();
    expectedSession = { tabs: list.map((t) => ({ url: t.url, title: t.title, pinned: t.pinned })), activeIndex: list.findIndex((t) => t.active) };
    assert(expectedSession.tabs.length >= 5 && expectedSession.tabs[0].pinned, 'a mixed set of tabs to restore', expectedSession);
    // the debounced save reaches session.json
    await waitFor(() => {
      try {
        const disk = JSON.parse(fs.readFileSync(path.join(profileDir, 'session.json'), 'utf8'));
        const data = disk.data || disk;
        return data.tabs.length === expectedSession.tabs.length && data.activeIndex === expectedSession.activeIndex && data.tabs.every((t, i) => t.url === expectedSession.tabs[i].url);
      } catch (err) {
        return false;
      }
    }, 'session.json to hold the current tabs', { timeout: 8000 });
  });

  server.releaseSlow();
  if (wants('core')) {
    await session.close();

    session = await launch({ userDataDir, problems });
    app = session.app;
    ui = session.ui;
    d = makeDriver(app, ui);
  }

  await step('session: after a relaunch the tabs, pinned state and active tab are restored', async () => {
    assert(expectedSession, 'the previous step prepared a session');
    await waitFor(async () => (await d.tabs()).length === expectedSession.tabs.length, 'the restored tab count');
    const list = await d.tabs();
    assertEqual(JSON.stringify(list.map((t) => t.url)), JSON.stringify(expectedSession.tabs.map((t) => t.url)), 'restored URLs in order');
    assertEqual(JSON.stringify(list.map((t) => t.pinned)), JSON.stringify(expectedSession.tabs.map((t) => t.pinned)), 'restored pinned flags');
    assertEqual(list.findIndex((t) => t.active), expectedSession.activeIndex, 'restored active tab');
    const guest = await d.waitForActive(base + '/long');
    assertEqual(await guest.title(), 'Long Read', 'the active tab really loaded');
    // lazy restore: only the active tab has a webview; the others show their saved titles
    const fresh = await d.tabs();
    assertEqual(fresh.filter((t) => t.loaded).length, 1, 'only the active tab is loaded');
    assertEqual(JSON.stringify(fresh.map((t) => t.title)), JSON.stringify(expectedSession.tabs.map((t) => t.title)), 'restored titles');
    assertEqual(await ui.evaluate(() => document.querySelectorAll('#pinned-tabs .tab').length), 1, 'one pinned tab in the strip');
    assertEqual(await ui.evaluate(() => document.querySelectorAll('.tab[data-unloaded]').length), expectedSession.tabs.length - 1, 'the other tabs are marked unloaded');
    // activating a lazy tab loads it
    const second = fresh.find((t) => t.url === base + '/second');
    await ui.locator('#tab-' + second.id).click();
    const loaded = await d.waitForActive(base + '/second');
    assertEqual(await loaded.title(), 'Second Page', 'a lazy tab loads when activated');
  });

  await step('persistence: bookmarks, settings, downloads and shortcuts survive the relaunch', async () => {
    const chips = await waitFor(() => ui.evaluate(() => { const list = Array.from(document.querySelectorAll('#bookmarks-bar .bm-chip-title')).map((n) => n.textContent); return list.length ? list : null; }), 'bookmark chips after the relaunch');
    assertEqual(JSON.stringify(chips), JSON.stringify(['Nimbus Test Home', 'Second Page']), 'bookmarks bar after the relaunch');
    // the pinned home tab is bookmarked: its star is filled once it is active
    const home = (await d.tabs()).find((t) => t.pinned);
    await ui.locator('#tab-' + home.id).click();
    await d.waitForActive(base + '/');
    await waitFor(async () => (await ui.locator('#btn-star').getAttribute('aria-pressed')) === 'true', 'the star to be filled for the bookmarked page');
    const settings = await d.settings();
    assertEqual(settings.startup, 'restore', 'startup setting');
    assertEqual(settings.searchEngine, 'local', 'search engine setting');
    assertEqual(settings.theme, 'light', 'theme setting');
    assertEqual(settings.downloadPath, downloadDir, 'download folder setting');
    assertEqual(await ui.evaluate(() => document.documentElement.getAttribute('data-theme')), 'light', 'theme attribute at boot comes from the store');
    const downloads = await ui.evaluate(() => window.nimbus.downloads.list());
    assertEqual(JSON.stringify(downloads.map((item) => item.filename + ':' + item.state)), JSON.stringify(['nimbus-slow-archive.bin:completed', 'nimbus-e2e-report.txt:completed']), 'download list after the relaunch');
    await d.menuCommand('New tab');
    const page = await d.waitForActive('nimbus://newtab/');
    await waitFor(async () => (await text(page, '.nt-tile .nt-tile-title')) === 'Forecast office', 'the edited shortcut tile after the relaunch');
    const bookmarksPage = await (async () => { await d.menuCommand('Show bookmarks'); return d.waitForActive('nimbus://bookmarks/'); })();
    await waitFor(() => bookmarksPage.evaluate(() => document.querySelectorAll('.bm-row').length === 2), 'both bookmarks on nimbus://bookmarks/ after the relaunch');
  });

  /* ======================================================================
   * 18. Profiles and profile cloning (test/profiles.e2e.js)
   * ==================================================================== */
  group = 'profiles';
  if (wants('profiles')) session = await profileSteps.run({ step, session, launch, makeDriver, userDataDir, downloadDir, server, base, problems });

  if (session) await session.close();

  /* ======================================================================
   * 19. Password manager (test/passwords.e2e.js)
   * ==================================================================== */
  group = 'passwords';
  if (wants('passwords')) await passwordSteps.run({ step, launch, makeDriver, problems, scratchDirs });

  /* ======================================================================
   * 19b. Real key presses, drag cancelling, sites without a favicon (test/regressions.e2e.js)
   * ==================================================================== */
  group = 'regressions';
  if (wants('regressions')) await regressionSteps.run({ step, launch, makeDriver, problems, scratchDirs });

  /* ======================================================================
   * 19c. Extensions (test/extensions.e2e.js)
   * ==================================================================== */
  group = 'extensions';
  if (wants('extensions')) await extensionSteps.run({ step, launch, makeDriver, problems, scratchDirs });

  /* ======================================================================
   * 19d. Moving a tab to another window: menu and drag (test/tabmove.e2e.js)
   * ==================================================================== */
  group = 'tabmove';
  if (wants('tabmove')) await tabMoveSteps.run({ step, launch, makeDriver, problems, scratchDirs });

  /* ======================================================================
   * 19e. Self-update from a local release server (test/update.e2e.js)
   * ==================================================================== */
  group = 'update';
  if (wants('update')) await updateSteps.run({ step, launch, makeDriver, problems, scratchDirs });

  /* ======================================================================
   * 19f. Import from Chrome (test/chrome-import.e2e.js)
   * ==================================================================== */
  group = 'chromeImport';
  if (wants('chromeImport')) await chromeImportSteps.run({ step, launch, makeDriver, problems, scratchDirs });

  await server.close();
  if (lateServer) await lateServer.close();

  /* ======================================================================
   * 20. Nothing may have logged an error anywhere
   * ==================================================================== */
  group = only.length ? only[0] : 'core';
  await step('no console errors, page errors or uncaught exceptions in main, the browser UI or any internal page', async () => {
    if (problems.length) {
      console.log('\n  Problems collected during the run:');
      for (const problem of problems) console.log('    [' + problem.where + '] ' + problem.text.split('\n').slice(0, 4).join('\n        '));
    }
    assertEqual(problems.length, 0, 'problems collected');
  });

  const failed = results.filter((r) => !r.passed);
  if (!failed.length) {
    // Keep the profile and the downloads of a failed run for inspection only.
    for (const dir of [userDataDir, downloadDir].concat(scratchDirs)) fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log('\n' + (results.length - failed.length) + ' passed, ' + failed.length + ' failed, ' + results.length + ' total');
  if (failed.length) {
    for (const r of failed) console.log('  FAILED: ' + r.name + ' — ' + r.error);
  }
  return failed.length ? 1 : 0;
}

main().then((code) => {
  process.exit(code);
}, (err) => {
  console.error('\nThe test run itself crashed:', err);
  process.exit(2);
});
