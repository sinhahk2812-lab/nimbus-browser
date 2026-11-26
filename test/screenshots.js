'use strict';

/**
 * Screenshots of the real running app with real loaded content.
 *
 *   xvfb-run -a node test/screenshots.js <output-directory>
 *
 * Each picture is the whole window as it is on the X display (ImageMagick
 * `import`), so the tab contents, the HTML popovers and the native window
 * controls are all in it. Device scale factor 1.
 *
 * Everything shown comes from browsing the local test site, with one
 * exception that is seeded on disk before the app starts: a few history
 * entries dated on earlier days, so the history page has several day groups.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { sleep, waitFor, tempDir, closedPort, startServer, launch, makeDriver, FIND_WORD } = require('./lib');

const OUT = path.resolve(process.argv[2] || path.join(__dirname, '..', 'screens'));
const DAY = 24 * 60 * 60 * 1000;

/**
 * Profiles: chip, profile menu, nimbus://profiles/ and its dialogs, two
 * windows of different profiles. Its own data directory, seeded in the root
 * on purpose (pre-profiles layout), so the migration runs first.
 *   NIMBUS_SHOTS_ONLY=profiles runs only this part.
 */
async function profileShots(problems) {
  const userDataDir = tempDir('nimbus-shots-profiles-');
  const server = await startServer();
  const base = server.base;
  fs.writeFileSync(path.join(userDataDir, 'settings.json'), JSON.stringify({ theme: 'light', accent: 'rain' }));
  const session = await launch({ userDataDir, problems });
  const { app, ui } = session;
  const d = makeDriver(app, ui);
  const capture = async (name, rect) => {
    await sleep(500);
    const file = path.join(OUT, name + '.png');
    execFileSync('import', ['-display', process.env.DISPLAY, '-window', 'root', '-crop', rect.width + 'x' + rect.height + '+' + rect.x + '+' + rect.y, '+repage', file]);
    console.log('  ' + file);
  };
  const place = async (page, x, width, height) => {
    const win = await app.browserWindow(page);
    return win.evaluate((browserWindow, b) => {
      browserWindow.setBounds({ x: b.x, y: 0, width: b.width, height: b.height });
      browserWindow.moveTop();
      return browserWindow.getBounds();
    }, { x, width, height });
  };
  const shot = async (name, page) => {
    const rect = await place(page || ui, 0, 1280, 820);
    // keep the pointer off anything with a hover state or a tooltip
    await (page || ui).mouse.move(900, 500);
    await capture(name, rect);
  };
  const profilesPage = async (page) => {
    await page.evaluate(() => window.NB.commands.run('open-profiles'));
    const guest = await d.waitForActive('nimbus://profiles/', page);
    await waitFor(() => guest.evaluate(() => document.querySelectorAll('#grid .profile-card').length > 0), 'profile cards');
    return guest;
  };

  await d.go(base + '/site/weather-desk');
  let page = await profilesPage(ui);
  await page.evaluate(() => window.nimbusPage.profiles.create({ name: 'Work', accent: 'sky', glyph: 'briefcase' }));
  const work = await d.windowOf('Work');
  await d.go(base + '/site/cloud-atlas', work);
  await page.evaluate(() => window.nimbusPage.profiles.create({ name: 'Family', accent: 'ember', glyph: 'heart' }));
  const family = await d.windowOf('Family');
  await (await app.browserWindow(family)).evaluate((browserWindow) => browserWindow.close());
  await waitFor(() => family.isClosed(), 'the third window to close');

  // two windows of different profiles, side by side
  await place(ui, 0, 640, 700);
  await place(work, 640, 640, 700);
  await ui.evaluate(() => window.NB.tabs.activate(window.NB.tabs.list[0].id));
  await capture('p08-two-profile-windows', { x: 0, y: 0, width: 1280, height: 700 });
  await (await app.browserWindow(work)).evaluate((browserWindow) => browserWindow.hide());

  // chip with several profiles, light and dark
  await shot('p01-profile-chip-light');
  await ui.evaluate(() => window.nimbus.settings.set({ theme: 'dark' }));
  await shot('p02-profile-chip-dark');
  await ui.evaluate(() => window.nimbus.settings.set({ theme: 'light' }));

  // profile menu
  // opened through the command (Ctrl+Shift+M), so no tooltip of the chip ends up in later pictures
  await ui.evaluate(() => window.NB.commands.run('profile-menu'));
  await waitFor(() => d.popoverOpen('profile-menu'), 'profile menu');
  await shot('p03-profile-menu');
  await ui.evaluate(() => window.NB.pop.close('silent'));

  // the page, light and dark
  page = await profilesPage(ui);
  await shot('p04-profiles-page-light');
  await ui.evaluate(() => window.nimbus.settings.set({ theme: 'dark' }));
  await shot('p05-profiles-page-dark');
  await ui.evaluate(() => window.nimbus.settings.set({ theme: 'light' }));

  // create dialog
  await page.locator('#add-profile').click();
  await page.locator('dialog[open] input[name="name"]').fill('School');
  await page.locator('dialog[open] .glyph-option[title="Globe"]').click();
  await shot('p06-add-profile-dialog');
  await page.locator('dialog[open] .btn-secondary').click();

  // clone dialog with its options
  await page.locator('.profile-card', { hasText: 'Work' }).locator('.icon-btn').click();
  await page.locator('.menu[role="menu"] .menu-item', { hasText: 'Clone…' }).click();
  await page.locator('dialog[open] input[name="name"]').waitFor();
  await shot('p07-clone-dialog');
  await page.locator('dialog[open] .btn-secondary').click();

  await session.close();
  await server.close();
  fs.rmSync(userDataDir, { recursive: true, force: true });
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  if (process.env.NIMBUS_SHOTS_ONLY === 'profiles') {
    const only = [];
    await profileShots(only);
    for (const problem of only) console.log('  [' + problem.where + '] ' + problem.text.split('\n')[0]);
    return only.length ? 1 : 0;
  }
  const problems = [];
  const userDataDir = tempDir('nimbus-shots-profile-');
  const downloadDir = tempDir('nimbus-shots-downloads-');
  const server = await startServer(Number(process.env.NIMBUS_SHOTS_PORT) || 0);
  const base = server.base;
  const sites = ['weather-desk', 'cloud-atlas', 'storm-watch', 'tide-tables', 'field-notes', 'night-sky', 'trail-maps'];

  // Earlier days for the history page (see the note at the top).
  const now = Date.now();
  const older = [
    ['/site/harbour-log', 'Harbour Log', 1, 2], ['/site/rain-gauge', 'Rain Gauge', 1, 5], ['/site/wind-rose', 'Wind Rose', 1, 9],
    ['/site/snow-line', 'Snow Line', 3, 3], ['/site/frost-map', 'Frost Map', 3, 7]
  ].map((item, index) => ({
    id: 'seeded' + index, url: base + item[0], title: item[1], favicon: base + '/icon/' + item[0].split('/')[2] + '.png',
    lastVisit: now - item[2] * DAY - item[3] * 3600 * 1000, visitCount: 1
  }));
  fs.writeFileSync(path.join(userDataDir, 'history.json'), JSON.stringify({ version: 1, entries: older }));

  // The very first picture comes from an untouched profile; everything after
  // it from the profile with the seeded history.
  const freshDir = tempDir('nimbus-shots-fresh-');
  let session = await launch({ userDataDir: freshDir, problems });
  let { app, ui } = session;
  let d = makeDriver(app, ui);

  /** Put a window at the top-left of the display, on top, and return its bounds. */
  const bounds = async (page) => {
    const win = await app.browserWindow(page || ui);
    return win.evaluate((browserWindow) => {
      browserWindow.setPosition(0, 0);
      browserWindow.moveTop();
      return browserWindow.getBounds();
    });
  };

  /** Capture the window from the X display. */
  async function shot(name, options) {
    const o = options || {};
    if (!o.keepPointer) await parkPointer(o.page);
    await sleep(o.settle === undefined ? 450 : o.settle);
    const b = await bounds(o.page);
    await sleep(120);
    const file = path.join(OUT, name + '.png');
    execFileSync('import', ['-display', process.env.DISPLAY, '-window', 'root', '-crop', b.width + 'x' + b.height + '+' + b.x + '+' + b.y, '+repage', file]);
    console.log('  ' + file);
    return file;
  }

  const setSettings = (patch) => ui.evaluate((p) => window.nimbus.settings.set(p), patch);
  const closePopover = () => ui.evaluate(() => { if (window.NB.pop.current) window.NB.pop.close('silent'); });
  const activateUrl = async (url) => {
    const tab = (await d.tabs()).find((t) => t.url === url);
    await ui.evaluate((id) => window.NB.tabs.activate(id, { focus: 'page' }), tab.id);
    return d.waitForActive(url);
  };
  // Rest the pointer on the empty part of the tab strip: nothing there has a
  // hover state or a tooltip, so neither ends up in the picture.
  const parkPointer = async (page) => {
    const host = page || ui;
    const point = await host.evaluate(() => {
      const rect = document.getElementById('tabstrip-drag').getBoundingClientRect();
      return { x: Math.round(rect.right - 12), y: Math.round(rect.top + rect.height / 2) };
    });
    await host.mouse.move(point.x - 6, point.y);
    await host.mouse.move(point.x, point.y);
  };

  /* ---- first run ---------------------------------------------------- */
  await d.waitForActive('nimbus://newtab/');
  await shot('01-newtab-first-run-light');
  await session.close();
  fs.rmSync(freshDir, { recursive: true, force: true });

  session = await launch({ userDataDir, problems });
  app = session.app;
  ui = session.ui;
  d = makeDriver(app, ui);
  await d.waitForActive('nimbus://newtab/');
  await setSettings({
    theme: 'light',
    downloadPath: downloadDir,
    searchEngines: (await d.settings()).searchEngines.concat([{ id: 'local', name: 'Local Search', searchUrl: base + '/search?q=%s', suggestUrl: base + '/suggest?q=%s' }])
  });
  await setSettings({ searchEngine: 'local' });

  /* ---- browse: history, bookmarks, tabs ------------------------------- */
  await d.go(base + '/');
  for (const name of sites) await d.go(base + '/site/' + name);
  for (const name of sites.slice(0, 4)) await d.go(base + '/site/' + name);          // a few repeat visits
  await d.go(base + '/long');
  // bookmarks: the star for the current page, the rest through the same store API the UI uses
  await ui.locator('#btn-star').click();
  await waitFor(() => d.popoverOpen('bookmark'), 'bookmark bubble');
  await shot('17-bookmark-bubble-light');
  await ui.locator('.bubble .btn-primary').click();
  await ui.evaluate(async (args) => {
    const [origin, names] = args;
    const label = (name) => name.replace(/(^|-)([a-z])/g, (m, dash, ch) => (dash ? ' ' : '') + ch.toUpperCase());
    for (const name of names.slice(0, 5)) {
      await window.nimbus.bookmarks.add({ url: origin + '/site/' + name, title: label(name), favicon: origin + '/icon/' + name + '.png', parentId: 'bar' });
    }
    const folder = await window.nimbus.bookmarks.addFolder({ title: 'Reading list', parentId: 'bar' });
    for (const name of names.slice(5)) {
      await window.nimbus.bookmarks.add({ url: origin + '/site/' + name, title: label(name), favicon: origin + '/icon/' + name + '.png', parentId: folder.id });
    }
    await window.nimbus.bookmarks.add({ url: origin + '/', title: 'Nimbus Test Home', favicon: origin + '/favicon.png', parentId: 'other' });
  }, [base, sites]);

  // tabs: [long] + home (pinned) + three sites
  await ui.locator('#new-tab-btn').click();
  await d.go(base + '/');
  await d.menuCommand('Pin tab');
  for (const name of ['weather-desk', 'cloud-atlas', 'storm-watch']) {
    await ui.locator('#new-tab-btn').click();
    await d.go(base + '/site/' + name);
  }
  await activateUrl(base + '/site/cloud-atlas');
  await shot('03-page-tabs-bookmarks-bar-light');

  /* ---- new tab with content -------------------------------------------- */
  await ui.locator('#new-tab-btn').click();
  await d.waitForActive('nimbus://newtab/');
  await waitFor(async () => (await (await d.activeGuest()).evaluate(() => document.querySelectorAll('.nt-tile').length)) > 1, 'tiles on the new tab page');
  {
    const newtab = await d.activeGuest();
    for (const [title, address] of [['Forecast office', base + '/site/weather-desk'], ['Cloud atlas', base + '/site/cloud-atlas'], ['Tides', base + '/site/tide-tables'], ['Night sky', base + '/site/night-sky'], ['Example', 'example.com']]) {
      await newtab.locator('#nt-add').click();
      await newtab.locator('dialog input[name="title"]').fill(title);
      await newtab.locator('dialog input[name="url"]').fill(address);
      if (title === 'Example') await shot('02c-newtab-add-shortcut-dialog-light');
      await newtab.locator('dialog button[type="submit"]').click();
      await waitFor(() => newtab.evaluate(() => !document.querySelector('dialog[open]')), 'dialog to close');
    }
    await newtab.mouse.click(40, 300);       // empty page area: no tile is hovered or focused in the picture
  }
  await shot('02-newtab-light');

  /* ---- omnibox suggestions --------------------------------------------- */
  await ui.locator('#omnibox').click();
  await ui.locator('#omnibox-input').fill('');
  await ui.keyboard.type('clou', { delay: 30 });
  await waitFor(() => ui.evaluate(() => document.querySelectorAll('#omnibox-list .omni-row').length >= 4), 'suggestions');
  await sleep(500);
  await shot('04-omnibox-suggestions-light');
  await d.key('Escape');
  await d.key('Escape');
  await d.menuCommand('Close tab');

  /* ---- find bar ------------------------------------------------------------ */
  await activateUrl(base + '/long');
  await d.menuCommand('Find in page…');
  await waitFor(() => ui.evaluate(() => !document.getElementById('findbar').hidden), 'find bar');
  await ui.keyboard.type(FIND_WORD, { delay: 10 });
  await waitFor(() => ui.evaluate(() => /of/.test(document.querySelector('#findbar .find-count').textContent)), 'match count');
  await ui.keyboard.press('Enter');
  await shot('07-find-bar-light');
  await d.key('Escape');

  /* ---- zoom bubble + site info ------------------------------------------------ */
  await d.menuCommand('Zoom in');
  await waitFor(() => d.popoverOpen('zoom'), 'zoom bubble');
  await shot('18-zoom-bubble-light', { settle: 200 });
  await d.menuCommand('Reset zoom');
  await closePopover();
  await ui.locator('#site-chip').click();
  await waitFor(() => d.popoverOpen('site-info'), 'site info');
  await shot('19-site-info-light');
  await closePopover();

  /* ---- downloads popover ----------------------------------------------------------- */
  await activateUrl(base + '/site/cloud-atlas');
  await d.go(base + '/');
  let guest = await d.activeGuest();
  await guest.locator('#link-download').click();
  await waitFor(async () => (await ui.evaluate(() => window.nimbus.downloads.list())).some((item) => item.state === 'completed'), 'first download');
  await closePopover();
  await guest.locator('#link-slow').click();
  await waitFor(async () => /^32 KB of 64 KB/.test(await ui.evaluate(() => { const row = document.querySelector('.dl-popover .dl-item .dl-status'); return row ? row.textContent : ''; })), 'progress in the popover');
  await closePopover();
  await ui.locator('#btn-downloads').click();
  await waitFor(() => d.popoverOpen('downloads'), 'downloads popover');
  await shot('06-downloads-popover-light');

  /* ---- downloads page (one file still in progress) ------------------------------------ */
  await ui.locator('.dl-popover .dl-header button').click();
  await d.waitForActive('nimbus://downloads/');
  await shot('11-downloads-page-light');
  server.releaseSlow();
  await waitFor(async () => (await ui.evaluate(() => window.nimbus.downloads.list())).every((item) => item.state === 'completed'), 'downloads to finish');

  /* ---- app menu -------------------------------------------------------------------------- */
  await activateUrl(base + '/');
  await ui.locator('#btn-menu').click();
  await waitFor(() => d.popoverOpen('app-menu'), 'app menu');
  await ui.mouse.move(1100, 330);
  await shot('08-app-menu-light', { keepPointer: true });
  await closePopover();

  /* ---- internal pages ---------------------------------------------------------------------- */
  await d.menuCommand('Show history');
  await d.waitForActive('nimbus://history/');
  await shot('09-history-page-light');
  await d.menuCommand('Show bookmarks');
  await d.waitForActive('nimbus://bookmarks/');
  await shot('10-bookmarks-page-light');
  await d.menuCommand('Settings');
  const settingsPage = await d.waitForActive('nimbus://settings/');
  await shot('12-settings-page-light');
  await settingsPage.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await shot('12b-settings-page-bottom-light');
  await settingsPage.locator('#clear-data').click();
  await waitFor(() => settingsPage.evaluate(() => !!document.querySelector('dialog[open]')), 'clear data dialog');
  await shot('12c-settings-clear-data-dialog-light');
  await settingsPage.locator('dialog .btn-secondary').click();
  await settingsPage.evaluate(() => window.scrollTo(0, 0));

  /* ---- error page ------------------------------------------------------------------------------ */
  const port = await closedPort();
  await ui.locator('#new-tab-btn').click();
  await d.waitForActive('nimbus://newtab/');
  await d.omnibox('http://127.0.0.1:' + port + '/reports/today');
  await d.waitForActive(/^nimbus:\/\/error\//);
  await shot('13-error-page-light');

  /* ---- dark: the same window ---------------------------------------------------------------------- */
  await setSettings({ theme: 'dark' });
  await sleep(400);
  await shot('13b-error-page-dark');
  await activateUrl(base + '/');
  await d.go(base + '/site/cloud-atlas');
  await shot('05-page-tabs-bookmarks-bar-dark');
  await ui.locator('#new-tab-btn').click();
  await d.waitForActive('nimbus://newtab/');
  await shot('02b-newtab-dark');
  await ui.locator('#omnibox').click();
  await ui.locator('#omnibox-input').fill('');
  await ui.keyboard.type('clou', { delay: 30 });
  await waitFor(() => ui.evaluate(() => document.querySelectorAll('#omnibox-list .omni-row').length >= 4), 'suggestions');
  await sleep(500);
  await shot('04b-omnibox-suggestions-dark');
  await d.key('Escape');
  await d.key('Escape');
  await d.menuCommand('Close tab');
  await ui.locator('#btn-menu').click();
  await waitFor(() => d.popoverOpen('app-menu'), 'app menu');
  await ui.mouse.move(1100, 330);
  await shot('08b-app-menu-dark', { keepPointer: true });
  await closePopover();
  await ui.locator('#btn-downloads').click();
  await waitFor(() => d.popoverOpen('downloads'), 'downloads popover');
  await shot('06b-downloads-popover-dark');
  await closePopover();
  for (const [command, url, name] of [['Show history', 'nimbus://history/', '09b-history-page-dark'], ['Show bookmarks', 'nimbus://bookmarks/', '10b-bookmarks-page-dark'], ['Downloads', 'nimbus://downloads/', '11b-downloads-page-dark'], ['Settings', 'nimbus://settings/', '12d-settings-page-dark']]) {
    await d.menuCommand(command);
    await d.waitForActive(url);
      await shot(name);
  }

  /* ---- compact density (dark, then light) ------------------------------------------------------------ */
  await setSettings({ density: 'compact' });
  await sleep(400);
  await shot('16b-compact-density-settings-dark');
  await setSettings({ theme: 'light' });
  await activateUrl(base + '/site/cloud-atlas');
  await shot('16-compact-density-light');
  await d.menuCommand('Show history');
  await d.waitForActive('nimbus://history/');
  await shot('16c-compact-density-history-light');
  await setSettings({ density: 'comfortable' });

  /* ---- private window ----------------------------------------------------------------------------------- */
  await sleep(400);
  const pui = await d.openPrivateWindow();
  const pd = makeDriver(app, pui);
  await pd.waitForActive('nimbus://newtab/', pui);
  await shot('14-private-window-newtab', { page: pui });
  await pd.go(base + '/site/night-sky', pui);
  await pui.locator('#new-tab-btn').click();
  await pd.go(base + '/site/tide-tables', pui);
  await shot('14b-private-window-page', { page: pui });
  await pui.locator('#btn-menu').click();
  await waitFor(() => pui.evaluate(() => window.NB.pop.isOpen('app-menu')), 'private app menu');
  await shot('14c-private-window-menu', { page: pui, keepPointer: true });
  await pui.evaluate(() => window.nimbus.win.close());
  await waitFor(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length === 1), 'private window to close');

  /* ---- 25 tabs ------------------------------------------------------------------------------------------------ */
  let count = (await d.tabs()).length;
  for (let n = 1; count < 25; n += 1, count += 1) {
    await ui.evaluate((url) => window.NB.tabs.create({ url, activate: false }), n % 3 === 0 ? base + '/site/' + sites[n % sites.length] : base + '/page/' + n);
  }
  await waitFor(async () => (await d.tabs()).filter((t) => t.loaded && !t.loading).length >= 25, '25 loaded tabs', { timeout: 30000 });
  const middle = (await d.tabs())[14];
  await ui.locator('#all-tabs-btn').waitFor({ state: 'visible' });
  await ui.evaluate((id) => window.NB.tabs.activate(id, { focus: 'page' }), middle.id);
  await sleep(700);
  await shot('15-tabs-overflow-25-light');
  await ui.locator('#all-tabs-btn').click();
  await waitFor(() => d.popoverOpen('all-tabs'), 'all tabs menu');
  await shot('15b-tabs-overflow-all-tabs-menu-light');
  await closePopover();
  await setSettings({ theme: 'dark' });
  await sleep(400);
  await shot('15c-tabs-overflow-25-dark');
  await setSettings({ theme: 'light' });

  /* ---- 800 px wide ------------------------------------------------------------------------------------------------ */
  // close most tabs again, keep 5
  for (const t of (await d.tabs()).slice(6)) await ui.evaluate((id) => window.NB.tabs.close(id, { silent: true }), t.id);
  await waitFor(async () => (await d.tabs()).length === 6, 'six tabs');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(800, 820));
  await sleep(500);
  await activateUrl(base + '/site/cloud-atlas').catch(async () => { const t = (await d.tabs()).find((x) => /site/.test(x.url)); await ui.evaluate((id) => window.NB.tabs.activate(id), t.id); });
  await shot('20-window-800-page-light');
  await ui.locator('#btn-menu').click();
  await waitFor(() => d.popoverOpen('app-menu'), 'app menu');
  await shot('20b-window-800-app-menu-light');
  await closePopover();
  await ui.locator('#omnibox').click();
  await ui.locator('#omnibox-input').fill('');
  await ui.keyboard.type('clou', { delay: 30 });
  await waitFor(() => ui.evaluate(() => document.querySelectorAll('#omnibox-list .omni-row').length >= 4), 'suggestions');
  await sleep(500);
  await shot('20c-window-800-omnibox-light');
  await d.key('Escape');
  await d.key('Escape');
  for (const [command, url, name] of [['Settings', 'nimbus://settings/', '20d-window-800-settings-light'], ['Show history', 'nimbus://history/', '20e-window-800-history-light'], ['Show bookmarks', 'nimbus://bookmarks/', '20f-window-800-bookmarks-light']]) {
    await d.menuCommand(command);
    await d.waitForActive(url);
      await shot(name);
  }
  await ui.locator('#new-tab-btn').click();
  await d.waitForActive('nimbus://newtab/');
  await shot('20g-window-800-newtab-light');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(480, 700));
  await sleep(500);
  await shot('21-window-480-newtab-light');
  await d.menuCommand('Settings');
  await d.waitForActive('nimbus://settings/');
  await shot('21b-window-480-settings-light');

  await session.close();
  await server.close();
  for (const dir of [userDataDir, downloadDir]) fs.rmSync(dir, { recursive: true, force: true });
  await profileShots(problems);
  if (problems.length) {
    console.log('\nProblems logged while taking screenshots:');
    for (const problem of problems) console.log('  [' + problem.where + '] ' + problem.text.split('\n')[0]);
    return 1;
  }
  console.log('\nScreenshots written to ' + OUT);
  return 0;
}

main().then((code) => process.exit(code), (err) => {
  console.error(err);
  process.exit(2);
});
