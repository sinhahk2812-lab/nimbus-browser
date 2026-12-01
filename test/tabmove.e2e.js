'use strict';

/**
 * End-to-end checks for moving a tab to another window: the "Move tab to new
 * window" row of the tab context menu, and dragging a tab out of the tab strip
 * (src/main/tabmove.js, src/renderer/js/tabs.js). Called from test/e2e.js;
 * runs its own app instance against its own small site.
 *
 * The drags are made with the real pointer (X11 XTEST, test/xinput.py): where
 * a dragged tab goes is decided in the main process from where the pointer is
 * on the screen, which input injected into one page does not move. Those
 * steps are skipped, and say so, where XTEST is not available.
 *
 * NIMBUS_E2E_SHOTS=<folder> also saves screenshots of the whole screen (the
 * context menu, the ghost of a dragged tab, the insertion marker, the window a
 * drop opened); it needs ImageMagick's `import`.
 */

const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawnSync } = require('child_process');
const { sleep, waitFor, assert, assertEqual, tempDir } = require('./lib');

const XINPUT = path.join(__dirname, 'xinput.py');
const SHOTS = process.env.NIMBUS_E2E_SHOTS || '';

/** /page/<name>: a tall page titled "Page <name>". */
async function startSite() {
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const named = /^\/page\/([a-z0-9]+)$/.exec(url.pathname);
    if (!named) {
      res.writeHead(404, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
      res.end('not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Page ' + named[1] + '</title>' +
      '<link rel="icon" href="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==">' +
      '</head><body style="margin:0;height:4000px"><h1>Page ' + named[1] + '</h1><p>A tall page.</p></body></html>');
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
    close() {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(() => resolve()));
    }
  };
}

/** Why the real pointer cannot be used here, or '' when it can. */
function xtestUnavailable() {
  if (process.platform !== 'linux') return 'the real pointer is moved through X11 XTEST, which is Linux-only (this is ' + process.platform + ')';
  const probe = spawnSync('python3', [XINPUT, 'check'], { encoding: 'utf8' });
  if (probe.error) return 'python3 is not available (' + probe.error.code + ')';
  if (probe.status !== 0) return (probe.stdout || probe.stderr || 'test/xinput.py check failed').trim().split('\n')[0];
  return '';
}

function xinput(...actions) {
  const done = spawnSync('python3', [XINPUT].concat(actions), { encoding: 'utf8' });
  if (done.error || done.status !== 0) throw new Error('test/xinput.py ' + actions.join(' ') + ' failed: ' + (done.error ? done.error.message : done.stdout + done.stderr));
}

/** Save the whole screen (only when NIMBUS_E2E_SHOTS names a folder). */
function shot(name) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  const done = spawnSync('import', ['-window', 'root', path.join(SHOTS, name + '.png')], { encoding: 'utf8' });
  if (done.error || done.status !== 0) console.log('        (no screenshot ' + name + ': ' + (done.error ? done.error.message : done.stderr.trim()) + ')');
}

async function run(options) {
  const { step, launch, makeDriver, problems, scratchDirs } = options;
  const site = await startSite();
  const base = site.base;
  const userDataDir = tempDir('nimbus-e2e-tabmove-');
  scratchDirs.push(userDataDir);
  const seen = [];
  const session = await launch({ userDataDir, problems: seen });
  const { app, ui } = session;
  const d = makeDriver(app, ui);
  const page = (name) => base + '/page/' + name;

  /* ------------------------------------------------------------- helpers */
  const urlsOf = async (host) => (await d.tabs(host)).map((t) => t.url);
  const names = async (host) => (await urlsOf(host)).map((url) => url.replace(base + '/page/', ''));
  const alive = () => d.uiPages();

  /** Run `action`, then return the browser window it opened. */
  async function newWindowFrom(action, label) {
    const known = new Set(alive());
    await action();
    const found = await waitFor(() => alive().find((candidate) => !known.has(candidate)) || null, label || 'a new window', { timeout: 20000 });
    await found.waitForLoadState('domcontentloaded');
    await waitFor(() => found.evaluate(() => !!(window.NB && window.NB.tabs && window.NB.tabs.active())), 'the new window to create its tab');
    return found;
  }

  async function closeWindow(host) {
    const win = await app.browserWindow(host);
    await win.evaluate((browserWindow) => browserWindow.close());
    await waitFor(() => host.isClosed(), 'the window to close');
  }

  async function place(host, x, y, width, height) {
    const win = await app.browserWindow(host);
    await win.evaluate((browserWindow, bounds) => {
      browserWindow.setBounds(bounds);
      browserWindow.show();
    }, { x, y, width: width || 620, height: height || 470 });
    await waitFor(async () => {
      const now = await win.evaluate((browserWindow) => browserWindow.getContentBounds());
      return now.x === x && now.y === y;
    }, 'the window to be at ' + x + ',' + y);
    await sleep(150);
  }

  /** Bring a window to the front the way a click on it does. */
  async function front(host) {
    const win = await app.browserWindow(host);
    await win.evaluate((browserWindow) => {
      browserWindow.moveTop();
      browserWindow.focus();
    });
    await sleep(120);
  }

  const boundsOf = async (host) => (await app.browserWindow(host)).evaluate((browserWindow) => browserWindow.getContentBounds());

  /** Screen position of a point of a window's UI: an element's centre, or with `edge` its left/right edge. */
  async function screenPoint(host, selector, edge) {
    const origin = await boundsOf(host);
    const at = await host.evaluate((input) => {
      const rect = document.querySelector(input.selector).getBoundingClientRect();
      const x = input.edge === 'left' ? rect.left + 3 : input.edge === 'right' ? rect.right - 3 : rect.left + rect.width / 2;
      return { x: Math.round(x), y: Math.round(rect.top + rect.height / 2) };
    }, { selector, edge: edge || '' });
    return { x: origin.x + at.x, y: origin.y + at.y };
  }

  const tabSelector = async (host, name) => {
    const tab = (await d.tabs(host)).find((t) => t.url === page(name));
    assert(tab, 'a tab showing /page/' + name, await names(host));
    return '#tab-' + tab.id;
  };

  /** Open /page/<name> tabs after the first one; the first tab navigates. */
  async function openPages(host, list) {
    for (let i = 0; i < list.length; i++) {
      if (i > 0) await host.locator('#new-tab-btn').click();
      await d.go(page(list[i]), host);
    }
  }

  /** Press the real pointer on a tab and pull it straight down, out of the strip. */
  async function pullOut(host, name, distance) {
    await front(host);
    const from = await screenPoint(host, await tabSelector(host, name));
    xinput('move:' + from.x + ',' + from.y, 'down:1', 'move:' + from.x + ',' + (from.y + 8), 'move:' + from.x + ',' + (from.y + 30),
      'move:' + from.x + ',' + (from.y + (distance || 120)));
    await waitFor(() => host.evaluate(() => !!document.querySelector('.tab[data-detached]') && !!document.querySelector('.tab-ghost')),
      'the tab to leave the strip and its ghost to show');
    return from;
  }

  async function moveTo(x, y) {
    xinput('move:' + Math.round((x + 0)) + ',' + Math.round(y - 6), 'move:' + Math.round(x) + ',' + Math.round(y));
    await sleep(120);
  }

  const dragState = (host) => host.evaluate(() => ({
    detached: !!document.querySelector('.tab[data-detached]'),
    dragging: !!document.querySelector('.tab[data-dragging]'),
    ghost: !!document.querySelector('.tab-ghost'),
    ghostTitle: document.querySelector('.tab-ghost .tab-title') ? document.querySelector('.tab-ghost .tab-title').textContent : '',
    marker: document.querySelector('.tab-drop-marker') ? Number(document.querySelector('.tab-drop-marker').dataset.index) : null
  }));

  /** Give the active tab a history (one ← two → three), a scroll position, zoom and mute. */
  async function enrich(host, list) {
    for (const name of list) await d.go(page(name), host);
    await host.evaluate(() => window.NB.tabs.back(window.NB.tabs.active()));
    const guest = await d.waitForActive(page(list[list.length - 2]), host);
    await guest.evaluate(() => window.scrollTo(0, 900));
    await host.evaluate(() => {
      window.NB.toolbar.zoomBy(1, 'menu');
      window.NB.tabs.setMuted(window.NB.tabs.active(), true);
    });
    await waitFor(async () => (await d.activeTab(host)).zoom === 110, 'zoom 110% in the tab about to move');
    if (await host.evaluate(() => window.NB.pop.current && window.NB.pop.close('silent'))) await sleep(50);
  }

  /** The state enrich() gave a tab, read in the window it moved to. */
  async function moved(host) {
    const guest = await d.waitForActive(/\/page\//, host);
    await waitFor(() => guest.evaluate(() => window.scrollY > 0).catch(() => false), 'the scroll position to come back', { timeout: 5000 }).catch(() => {});
    const tab = await d.activeTab(host);
    return {
      url: tab.url.replace(base, ''),
      title: tab.title,
      canBack: tab.canBack,
      canForward: tab.canForward,
      zoom: tab.zoom,
      zoomEngine: Math.round((await host.evaluate(() => window.NB.tabs.active().webview.getZoomFactor())) * 100),
      muted: await host.evaluate(() => { const t = window.NB.tabs.active(); return [!!t.muted, t.webview.isAudioMuted(), t.el.hasAttribute('data-muted')].join(); }),
      scrollY: await guest.evaluate(() => Math.round(window.scrollY)),
      icon: await host.evaluate(() => window.NB.tabs.active().el.querySelector('.tab-icon').dataset.kind)
    };
  }
  const RICH = JSON.stringify({ url: '/page/two', title: 'Page two', canBack: true, canForward: true, zoom: 110, zoomEngine: 110, muted: 'true,true,true', scrollY: 900, icon: 'img' });

  const real = xtestUnavailable();
  async function pointerStep(name, fn) {
    if (real) console.log('  SKIP  ' + name + '\n        not run: ' + real);
    else await step(name, fn);
  }

  /* ------------------------------------------------- screenshot: the menu */
  // Before any native menu is replaced by the test's stand-in (pickFromNextNativeMenu).
  if (SHOTS && !real) {
    await openPages(ui, ['a', 'b']);
    await place(ui, 0, 0);
    const at = await screenPoint(ui, await tabSelector(ui, 'b'));
    xinput('move:' + at.x + ',' + at.y, 'click:3', 'sleep:700');
    shot('4-context-menu');
    xinput('key:esc', 'sleep:300');
    await ui.evaluate(() => window.NB.tabs.close(window.NB.tabs.activeId, { silent: true }));
    await d.go('nimbus://newtab/');
  }

  /* --------------------------------------------------------- stage 1: menu */
  await step('tab move: "Move tab to new window" is off for a window\'s only tab, and moves a tab with its history, scroll position, zoom, pin and mute', async () => {
    await d.go(page('a'));
    const only = (await d.tabs())[0];
    await d.pickFromNextNativeMenu('Move tab to new window');
    await ui.locator('#tab-' + only.id).click({ button: 'right' });
    await sleep(500);
    const shown = (await d.nativeMenusShown()).pop();
    assertEqual(JSON.stringify(shown.slice(0, 3)), JSON.stringify(['New tab to the right', 'Move tab to new window', 'Reload']), 'the row sits under "New tab to the right"');
    assertEqual(alive().length, 1, 'windows after choosing the row for the only tab (it is disabled)');
    assertEqual(await ui.evaluate(() => window.NB.tabs.moveToNewWindow(window.NB.tabs.active())), false, 'the UI refuses to move its only tab');

    await ui.locator('#new-tab-btn').click();
    await enrich(ui, ['one', 'two', 'three']);
    await ui.evaluate(() => window.NB.tabs.togglePin(window.NB.tabs.active()));
    const visits = () => ui.evaluate((url) => window.nimbus.history.search({ query: url }).then((found) => {
      const list = Array.isArray(found) ? found : (found && found.items) || [];
      const entry = list.find((item) => item.url === url);
      return entry ? entry.visitCount : -1;
    }), page('two'));
    const visitsBefore = await visits();
    const couldReopen = await ui.evaluate(() => window.NB.tabs.canReopen());
    const tab = await d.activeTab();
    const fresh = await newWindowFrom(async () => {
      await d.pickFromNextNativeMenu('Move tab to new window');
      await ui.locator('#tab-' + tab.id).click({ button: 'right' });
    }, 'the window the tab moves to');

    await waitFor(async () => (await d.tabs()).length === 1, 'the tab to leave the first window');
    assertEqual(JSON.stringify(await names(ui)), JSON.stringify(['a']), 'tabs left in the first window');
    assertEqual(await ui.evaluate(() => window.NB.tabs.canReopen()), couldReopen, 'a moved tab is not a closed tab ("Reopen closed tab" does not offer it)');
    assertEqual(JSON.stringify(await moved(fresh)), RICH, 'the tab in its new window');
    assertEqual((await d.tabs(fresh)).length, 1, 'the new window has just that tab');
    assertEqual((await d.activeTab(fresh)).pinned, true, 'still pinned');
    assertEqual(JSON.stringify(await fresh.evaluate(() => [window.NB.profile.name, window.NB.isPrivate, window.NB.partition])), JSON.stringify(['Personal', false, 'persist:nimbus']), 'profile, private-ness and partition of the new window');
    assertEqual(await visits(), visitsBefore, 'visits recorded for the page (opening it again in the new window is not a visit)');

    // the history that came along works
    await fresh.evaluate(() => window.NB.tabs.back(window.NB.tabs.active()));
    await d.waitForActive(page('one'), fresh);
    await fresh.evaluate(() => { window.NB.tabs.forward(window.NB.tabs.active()); });
    await d.waitForActive(page('two'), fresh);
    await fresh.evaluate(() => { window.NB.tabs.forward(window.NB.tabs.active()); });
    await d.waitForActive(page('three'), fresh);
    // zoom is kept per site by the session: put it back for the steps that follow
    await fresh.evaluate(() => window.NB.toolbar.zoomBy(-1, 'menu'));
    await waitFor(async () => (await d.activeTab(fresh)).zoom === 100, 'zoom back at 100%');
    await closeWindow(fresh);
  });

  await step('tab move: a tab that has not been loaded yet moves with its address, and a failed move keeps the tab', async () => {
    // an unloaded tab (as after a session restore): no page, so no history to carry
    await ui.evaluate((url) => { window.NB.tabs.create({ url, title: 'Sleeping', activate: false, lazy: true }); }, page('lazy'));
    const lazy = (await d.tabs()).find((t) => t.url === page('lazy'));
    assertEqual(lazy.loaded, false, 'the tab has no page yet');
    const fresh = await newWindowFrom(() => ui.evaluate((id) => { window.NB.tabs.moveToNewWindow(window.NB.tabs.get(id)); }, lazy.id));
    await d.waitForActive(page('lazy'), fresh);
    assertEqual(JSON.stringify(await names(ui)), JSON.stringify(['a']), 'tabs left in the first window');
    await closeWindow(fresh);

    // main refuses an address a tab may not show: nothing opens, the tab stays
    await ui.locator('#new-tab-btn').click();
    await d.go(page('keep'));
    const before = alive().length;
    assertEqual(JSON.stringify(await ui.evaluate(() => window.nimbus.tabs.moveToNewWindow({ url: 'javascript:alert(1)' }))), JSON.stringify({ ok: false, reason: 'bad-tab' }), 'a javascript: address');
    assertEqual(JSON.stringify(await ui.evaluate(() => window.nimbus.tabs.drop({ url: 'chrome://settings/' }, { allowNewWindow: true }))), JSON.stringify({ ok: false, reason: 'bad-tab' }), 'a chrome: address');
    assertEqual(await ui.evaluate(() => window.nimbus.tabs.adopted('0'.repeat(32), { ok: true, index: 0 })), false, 'an answer to a question main never asked');
    await sleep(300);
    assertEqual(alive().length, before, 'no window opened');
    assertEqual(JSON.stringify(await names(ui)), JSON.stringify(['a', 'keep']), 'the tabs are where they were');
    await ui.evaluate(() => window.NB.tabs.close(window.NB.tabs.activeId, { silent: true }));

    // a history that main no longer holds (used up, or never issued for this window): the address still opens
    await ui.evaluate((url) => { window.NB.tabs.create({ url, restore: 'f'.repeat(32), activate: true, focus: 'page' }); }, page('late'));
    await d.waitForActive(page('late'));
    assertEqual((await d.activeTab()).canBack, false, 'nothing was restored for an unknown token');
    await ui.evaluate(() => window.NB.tabs.close(window.NB.tabs.activeId, { silent: true }));
  });

  let work = null;
  let priv = null;
  await step('tab move: a tab moved out of a private window stays in that window\'s private session; windows of other profiles and normal windows never get it', async () => {
    priv = await d.openPrivateWindow();
    await openPages(priv, ['p1', 'p2']);
    const partition = await priv.evaluate(() => window.NB.partition);
    assert(/^nimbus-private-\d+$/.test(partition), 'the private window has an in-memory partition', partition);
    await (await d.activeGuest(priv)).evaluate(() => { document.cookie = 'who=private; path=/'; });

    const tab = await d.activeTab(priv);
    const second = await newWindowFrom(() => priv.evaluate((id) => { window.NB.tabs.moveToNewWindow(window.NB.tabs.get(id)); }, tab.id), 'the second private window');
    const guest = await d.waitForActive(page('p2'), second);
    assertEqual(JSON.stringify(await second.evaluate(() => [window.NB.profile.name, window.NB.isPrivate, window.NB.partition])), JSON.stringify(['Personal', true, partition]), 'the new window is private and shares the partition');
    assertEqual(await second.evaluate(() => !document.getElementById('private-badge').hidden), true, 'it shows the private badge');
    assertEqual(await guest.evaluate(() => document.cookie), 'who=private', 'the page is still in the same private session');
    assertEqual(JSON.stringify(await names(priv)), JSON.stringify(['p1']), 'tabs left in the first private window');
    // the normal window has none of it
    await ui.locator('#new-tab-btn').click();
    const normal = await d.go(page('p2'));
    assertEqual(await normal.evaluate(() => document.cookie), '', 'the normal window does not see the private cookie');
    assertEqual(await ui.evaluate((url) => window.nimbus.history.search({ query: url }).then((found) => (Array.isArray(found) ? found : (found && found.items) || []).filter((item) => /\/page\/p1$/.test(item.url)).length), base), 0, 'private pages are not in the history');
    await ui.evaluate(() => window.NB.tabs.close(window.NB.tabs.activeId, { silent: true }));

    // the session lives until its last window closes
    await closeWindow(priv);
    await second.evaluate(() => window.NB.tabs.reload(window.NB.tabs.active()));
    await sleep(300);
    assertEqual(await (await d.waitForActive(page('p2'), second)).evaluate(() => document.cookie), 'who=private', 'the cookie after the first private window closed');
    priv = second;

    // a second profile, for the refusals below
    await ui.locator('#new-tab-btn').click();
    const profilesPage = await d.go('nimbus://profiles/');
    const created = await profilesPage.evaluate(() => window.nimbusPage.profiles.create({ name: 'Work', accent: 'sky', glyph: 'home' }));
    assert(created && created.ok, 'the profile Work is created', created);
    await profilesPage.evaluate(() => window.nimbusPage.profiles.list().then((state) => window.nimbusPage.profiles.open(state.profiles.find((p) => p.name === 'Work').id)));
    work = await d.windowOf('Work');
    await ui.evaluate(() => window.NB.tabs.close(window.NB.tabs.activeId, { silent: true }));
    await openPages(work, ['w1', 'w2']);

    // A window of Work asking to move a tab of Personal: it gets a window of its own profile
    // and nothing of the other tab's history (main reads history only from the caller's own tabs).
    await d.go(page('h1'));
    await d.go(page('h2'));
    const foreign = await ui.evaluate(() => window.NB.tabs.active().webview.getWebContentsId());
    const stolen = await newWindowFrom(() => work.evaluate((input) => { window.nimbus.tabs.moveToNewWindow({ url: input.url, webContentsId: input.id }); }, { url: page('h2'), id: foreign }));
    await d.waitForActive(page('h2'), stolen);
    assertEqual(JSON.stringify(await stolen.evaluate(() => [window.NB.profile.name, window.NB.isPrivate])), JSON.stringify(['Work', false]), 'the window belongs to the asking window\'s profile');
    assertEqual((await d.activeTab(stolen)).canBack, false, 'the other profile\'s back/forward list did not come along');
    assertEqual(JSON.stringify(await names(ui)), JSON.stringify(['h2']), 'the tab of Personal is untouched');
    await closeWindow(stolen);
    await d.go(page('a'));
  });

  /* --------------------------------------------------------- stage 2: drag */
  let other = null;
  await pointerStep('tab drag: pulling a tab out of the strip shows its ghost, and releasing it over empty space opens a window at the pointer with the tab and its state', async () => {
    // four windows side by side and below each other, none overlapping
    await place(ui, 0, 0);
    await place(work, 0, 500);
    await place(priv, 640, 500);
    other = await newWindowFrom(() => ui.evaluate(() => window.nimbus.win.newWindow()), 'a second window of Personal');
    await place(other, 640, 0);
    await openPages(other, ['x', 'y', 'z']);

    await ui.locator('#new-tab-btn').click();
    await enrich(ui, ['one', 'two', 'three']);
    await ui.locator('#new-tab-btn').click();
    await d.go(page('c'));
    await ui.evaluate((url) => window.NB.tabs.activate(window.NB.tabs.list.find((t) => t.url === url).id), page('two'));
    assertEqual(JSON.stringify(await names(ui)), JSON.stringify(['a', 'two', 'c']), 'tabs before the drag');

    await pullOut(ui, 'two', 150);
    const mid = await dragState(ui);
    assertEqual(JSON.stringify(mid), JSON.stringify({ detached: true, dragging: true, ghost: true, ghostTitle: 'Page two', marker: null }), 'the tab while it is out of the strip');
    assertEqual(JSON.stringify(await names(ui)), JSON.stringify(['a', 'two', 'c']), 'the tab keeps its place until it is dropped');
    const ghost = await ui.evaluate(() => { const r = document.querySelector('.tab-ghost').getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; });
    const pointer = await app.evaluate(({ screen }) => screen.getCursorScreenPoint());
    assert(pointer.x >= ghost.x && pointer.x <= ghost.x + ghost.w && pointer.y >= ghost.y && pointer.y <= ghost.y + ghost.h, 'the ghost is under the pointer', { ghost, pointer });
    shot('1-ghost-mid-drag');

    // empty space: right of the first window's bottom edge, over no window's tab strip
    const drop = { x: 300, y: 478 };
    const fresh = await newWindowFrom(async () => {
      await moveTo(drop.x, drop.y);
      xinput('up:1');
    }, 'the window the drop opens');
    await waitFor(async () => (await d.tabs()).length === 2, 'the tab to leave the first window');
    assertEqual(JSON.stringify(await names(ui)), JSON.stringify(['a', 'c']), 'tabs left in the first window');
    assertEqual(JSON.stringify(await moved(fresh)), RICH, 'the tab in the window the drop opened');
    assertEqual(JSON.stringify(await fresh.evaluate(() => [window.NB.profile.name, window.NB.isPrivate])), JSON.stringify(['Personal', false]), 'profile of the new window');
    const bounds = await boundsOf(fresh);
    assertEqual(JSON.stringify([bounds.x, bounds.y, bounds.width, bounds.height]), JSON.stringify([drop.x - 150, drop.y - 20, 620, 470]), 'the window opens with the pointer on its first tab, at the source window\'s size');
    assertEqual(JSON.stringify(await dragState(ui)), JSON.stringify({ detached: false, dragging: false, ghost: false, ghostTitle: '', marker: null }), 'nothing of the drag is left in the first window');
    shot('3-window-opened-by-drop');
    await fresh.evaluate(() => window.NB.toolbar.zoomBy(-1, 'menu'));
    await waitFor(async () => (await d.activeTab(fresh)).zoom === 100, 'zoom back at 100%');
    await closeWindow(fresh);
  });

  await pointerStep('tab drag: over another window of the same profile the strip shows where the tab would go, and dropping it there inserts it at that place; a pinned tab stays pinned', async () => {
    assertEqual(JSON.stringify(await names(other)), JSON.stringify(['x', 'y', 'z']), 'tabs of the second window');
    await pullOut(ui, 'c');
    // between x and y: the left edge of y
    const gap = await screenPoint(other, await tabSelector(other, 'y'), 'left');
    await moveTo(gap.x, gap.y);
    await waitFor(async () => (await dragState(other)).marker === 1, 'the insertion marker between the first and second tab');
    const over = await dragState(other);
    assertEqual(JSON.stringify([over.ghost, over.ghostTitle, over.marker]), JSON.stringify([true, 'Page c', 1]), 'ghost and marker in the window under the pointer');
    const marker = await other.evaluate((selector) => {
      const m = document.querySelector('.tab-drop-marker').getBoundingClientRect();
      const y = document.querySelector(selector).getBoundingClientRect();
      return { off: Math.abs(m.left + m.width / 2 - y.left), colour: getComputedStyle(document.querySelector('.tab-drop-marker')).backgroundColor, accent: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() };
    }, await tabSelector(other, 'y'));
    assert(marker.off <= 2, 'the marker sits at the left edge of the tab it would go before', marker);
    assertEqual(JSON.stringify(await dragState(work)), JSON.stringify({ detached: false, dragging: false, ghost: false, ghostTitle: '', marker: null }), 'a window of another profile shows nothing');
    shot('2-insertion-marker');
    // further right: after the last tab
    const end = await screenPoint(other, await tabSelector(other, 'z'), 'right');
    await moveTo(end.x, end.y);
    await waitFor(async () => (await dragState(other)).marker === 3, 'the marker after the last tab');
    await moveTo(gap.x, gap.y);
    await waitFor(async () => (await dragState(other)).marker === 1, 'the marker back between the first and second tab');
    xinput('up:1');
    await waitFor(async () => (await d.tabs(other)).length === 4, 'the tab to arrive in the second window');
    await d.waitForActive(page('c'), other);
    assertEqual(JSON.stringify(await names(other)), JSON.stringify(['x', 'c', 'y', 'z']), 'tabs of the second window after the drop');
    await waitFor(async () => (await d.tabs()).length === 1, 'the tab to leave the first window');
    assertEqual(JSON.stringify(await names(ui)), JSON.stringify(['a']), 'tabs left in the first window');
    assertEqual(JSON.stringify(await dragState(other)), JSON.stringify({ detached: false, dragging: false, ghost: false, ghostTitle: '', marker: null }), 'ghost and marker are gone after the drop');

    // a pinned tab dropped at the far right still joins the pinned tabs, at the front
    await ui.locator('#new-tab-btn').click();
    await d.go(page('pin'));
    await ui.evaluate(() => window.NB.tabs.togglePin(window.NB.tabs.active()));
    assertEqual(JSON.stringify(await names(ui)), JSON.stringify(['pin', 'a']), 'the pinned tab comes first');
    await pullOut(ui, 'pin');
    const far = await screenPoint(other, await tabSelector(other, 'z'), 'right');
    await moveTo(far.x, far.y);
    await waitFor(async () => (await dragState(other)).marker === 0, 'the marker at the start of the strip for a pinned tab');
    xinput('up:1');
    await waitFor(async () => (await d.tabs(other)).length === 5, 'the pinned tab to arrive');
    await d.waitForActive(page('pin'), other);
    assertEqual(JSON.stringify((await d.tabs(other)).map((t) => t.url.replace(base + '/page/', '') + (t.pinned ? '*' : ''))), JSON.stringify(['pin*', 'x', 'c', 'y', 'z']), 'tabs of the second window (* = pinned)');
    await other.evaluate(() => window.NB.tabs.togglePin(window.NB.tabs.active()));
  });

  await pointerStep('tab drag: a window\'s only tab stays put when dropped on empty space, and moves when dropped on another window\'s strip, closing the emptied window', async () => {
    assertEqual(JSON.stringify(await names(ui)), JSON.stringify(['a']), 'the first window has one tab');
    const windows = alive().length;
    await pullOut(ui, 'a');
    await moveTo(300, 300);
    xinput('up:1');
    await sleep(700);
    assertEqual(alive().length, windows, 'no window opened or closed');
    assertEqual(JSON.stringify(await names(ui)), JSON.stringify(['a']), 'the tab is still there');
    assertEqual(JSON.stringify(await dragState(ui)), JSON.stringify({ detached: false, dragging: false, ghost: false, ghostTitle: '', marker: null }), 'the drag is over');

    // a third window with a single tab, dropped at the start of the second window's strip
    const single = await newWindowFrom(() => ui.evaluate(() => window.nimbus.win.newWindow()), 'a window with one tab');
    await place(single, 320, 250, 620, 240);
    await d.go(page('solo'), single);
    const before = await names(other);
    await pullOut(single, 'solo', 60);
    const start = await screenPoint(other, await tabSelector(other, before[0]), 'left');
    await moveTo(start.x, start.y);
    await waitFor(async () => (await dragState(other)).marker === 0, 'the marker at the start of the second window\'s strip');
    xinput('up:1');
    await waitFor(() => single.isClosed(), 'the emptied window to close');
    await d.waitForActive(page('solo'), other);
    assertEqual(JSON.stringify(await names(other)), JSON.stringify(['solo'].concat(before)), 'tabs of the second window');
    assertEqual(alive().length, windows, 'windows after the move');
  });

  await pointerStep('tab drag: a tab dropped on the strip of another profile\'s window, or across normal and private windows, never goes there', async () => {
    const cases = [
      { from: other, name: 'solo', onto: work, label: 'Personal → Work', profile: 'Personal', isPrivate: false },
      { from: other, name: 'x', onto: priv, label: 'normal → private', profile: 'Personal', isPrivate: false },
      { from: priv, name: 'p2', onto: other, label: 'private → normal', profile: 'Personal', isPrivate: true }
    ];
    // the private window needs a second tab to give one away
    await priv.locator('#new-tab-btn').click();
    await d.go(page('p3'), priv);
    await priv.evaluate((url) => window.NB.tabs.activate(window.NB.tabs.list.find((t) => t.url === url).id), page('p2'));
    for (const item of cases) {
      const targetBefore = JSON.stringify(await names(item.onto));
      await pullOut(item.from, item.name, 60);
      const at = await screenPoint(item.onto, '#tabs .tab');
      await moveTo(at.x, at.y);
      await sleep(250);
      assertEqual(JSON.stringify(await dragState(item.onto)), JSON.stringify({ detached: false, dragging: false, ghost: false, ghostTitle: '', marker: null }), item.label + ': the window under the pointer shows no ghost and no marker');
      // the tab opens in a window of its own profile and session instead
      const fresh = await newWindowFrom(async () => xinput('up:1'), item.label + ': a window of the tab\'s own kind');
      await d.waitForActive(page(item.name), fresh);
      assertEqual(JSON.stringify(await names(item.onto)), targetBefore, item.label + ': tabs of the window it was dropped on');
      assertEqual(JSON.stringify(await fresh.evaluate(() => [window.NB.profile.name, window.NB.isPrivate])), JSON.stringify([item.profile, item.isPrivate]), item.label + ': profile and private-ness of the window the tab went to');
      assertEqual(await fresh.evaluate(() => window.NB.partition), await item.from.evaluate(() => window.NB.partition), item.label + ': partition of that window');
      await closeWindow(fresh);
    }
  });

  await pointerStep('tab drag: Escape cancels a tab that is out of the strip, coming back into the strip resumes reordering, and reordering still works', async () => {
    await openPages(ui, ['a', 'r1', 'r2']);
    assertEqual(JSON.stringify(await names(ui)), JSON.stringify(['a', 'r1', 'r2']), 'tabs of the first window');
    const otherBefore = JSON.stringify(await names(other));
    const windows = alive().length;

    // out of the strip, over the second window's strip, then Escape (it reaches the page that has the focus)
    await pullOut(ui, 'r1');
    const over = await screenPoint(other, '#tabs .tab');
    await moveTo(over.x, over.y);
    await waitFor(async () => (await dragState(other)).marker !== null, 'the marker in the second window');
    const pressed = await ui.evaluate(() => window.NB.tabs.active().webview.getWebContentsId());
    await app.evaluate(({ webContents }, id) => {
      const guest = webContents.fromId(id);
      guest.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
      guest.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
    }, pressed);
    await waitFor(async () => !(await dragState(ui)).dragging, 'the drag to end on Escape, with the button still down');
    await waitFor(async () => (await dragState(other)).marker === null && !(await dragState(other)).ghost, 'ghost and marker to leave the second window');
    xinput('up:1');
    await sleep(600);
    assertEqual(alive().length, windows, 'windows after Escape');
    assertEqual(JSON.stringify(await names(ui)), JSON.stringify(['a', 'r1', 'r2']), 'tabs of the first window after Escape');
    assertEqual(JSON.stringify(await names(other)), otherBefore, 'tabs of the second window after Escape');

    // out and back in: the tab is reordered where it is released, not moved to a window
    const from = await pullOut(ui, 'a');
    const last = await screenPoint(ui, await tabSelector(ui, 'r2'));
    await moveTo(last.x + 20, from.y + 60);
    await moveTo(last.x + 20, from.y);
    await waitFor(async () => { const s = await dragState(ui); return s.dragging && !s.detached && !s.ghost; }, 'the tab to be back in the strip');
    xinput('up:1');
    await waitFor(() => ui.evaluate(() => !document.querySelector('.tab[data-dragging], .tab[data-settling]')), 'the drag to settle');
    assertEqual(JSON.stringify(await names(ui)), JSON.stringify(['r1', 'r2', 'a']), 'tab order after coming back into the strip');
    assertEqual(alive().length, windows, 'windows after the reorder');

    // a plain drag along the strip, and the pinned rule: an unpinned tab cannot pass a pinned one
    await ui.evaluate((url) => window.NB.tabs.togglePin(window.NB.tabs.list.find((t) => t.url === url)), page('r1'));
    const a = await screenPoint(ui, await tabSelector(ui, 'a'));
    const pinned = await screenPoint(ui, await tabSelector(ui, 'r1'));
    xinput('move:' + a.x + ',' + a.y, 'down:1', 'move:' + (a.x - 12) + ',' + a.y, 'move:' + (pinned.x + 4) + ',' + a.y, 'sleep:150', 'up:1');
    await waitFor(() => ui.evaluate(() => !document.querySelector('.tab[data-dragging], .tab[data-settling]')), 'the drag to settle');
    assertEqual(JSON.stringify((await d.tabs()).map((t) => t.url.replace(base + '/page/', '') + (t.pinned ? '*' : ''))), JSON.stringify(['r1*', 'a', 'r2']), 'tab order after dragging left past everything (* = pinned)');
    assertEqual(alive().length, windows, 'windows after the plain drag');
  });

  await session.drainMainErrors();
  await session.close();
  await site.close();
  for (const problem of seen) problems.push(problem);
}

module.exports = { run };
