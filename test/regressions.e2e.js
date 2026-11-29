'use strict';

/**
 * End-to-end checks for three defects that the main run could not see because
 * it never used the input path or the kind of site that showed them. Called
 * from test/e2e.js; runs its own app instance against its own small site.
 *
 *   1. Ctrl+M mutes the tab — pressed as a real key (X11 XTEST, test/xinput.py),
 *      because clicking the menu item, as the main run does, cannot tell
 *      whether another item has taken the accelerator.
 *   2. Escape (and a cancelled pointer) puts a dragged tab or bookmark chip back.
 *   3. A site without a favicon logs nothing in the browser UI.
 */

const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawnSync } = require('child_process');
const { sleep, waitFor, assert, assertEqual, tempDir } = require('./lib');

const XINPUT = path.join(__dirname, 'xinput.py');

/** A 1 x 1 transparent PNG. */
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

/**
 * A site whose pages name no icon and which has no /favicon.ico (404), plus
 * one page (/with-icon) that names a real one. /bm-icon.png is a real icon no
 * page names (a bookmark does); `fetches` keeps how each path was asked for.
 */
async function startSite() {
  const requests = [];
  const fetches = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    requests.push(url.pathname);
    fetches.push({ path: url.pathname, dest: req.headers['sec-fetch-dest'] || '', referer: req.headers.referer || '' });
    const html = (title, head) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('<!doctype html><html lang="en"><head><meta charset="utf-8"><title>' + title + '</title>' + (head || '') +
        '</head><body><h1>' + title + '</h1><p>A plain page.</p></body></html>');
    };
    const named = /^\/plain\/([a-z]+)$/.exec(url.pathname);
    if (named) html('Plain ' + named[1]);
    else if (url.pathname === '/with-icon') html('With icon', '<link rel="icon" type="image/png" href="/icon.png">');
    else if (url.pathname === '/icon.png' || url.pathname === '/bm-icon.png') {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
      res.end(PIXEL);
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
      res.end('not found');
    }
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
    requests,
    fetches,
    close() {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(() => resolve()));
    }
  };
}

/** Why real key presses cannot be sent here, or '' when they can. */
function xtestUnavailable() {
  if (process.platform !== 'linux') return 'real key presses are sent through X11 XTEST, which is Linux-only (this is ' + process.platform + ')';
  const probe = spawnSync('python3', [XINPUT, 'check'], { encoding: 'utf8' });
  if (probe.error) return 'python3 is not available (' + probe.error.code + ')';
  if (probe.status !== 0) return (probe.stdout || probe.stderr || 'test/xinput.py check failed').trim().split('\n')[0];
  return '';
}

function xinput(...actions) {
  const done = spawnSync('python3', [XINPUT].concat(actions), { encoding: 'utf8' });
  if (done.error || done.status !== 0) throw new Error('test/xinput.py ' + actions.join(' ') + ' failed: ' + (done.error ? done.error.message : done.stdout + done.stderr));
}

async function run(options) {
  const { step, launch, makeDriver, problems, scratchDirs } = options;
  const site = await startSite();
  const base = site.base;
  const userDataDir = tempDir('nimbus-e2e-regressions-');
  scratchDirs.push(userDataDir);
  // Console errors, page errors and main-process errors of this app instance.
  const seen = [];
  const session = await launch({ userDataDir, problems: seen });
  const { app, ui } = session;
  const d = makeDriver(app, ui);

  const order = (selector) => ui.evaluate((sel) => Array.from(document.querySelectorAll(sel)).map((n) => n.getAttribute('aria-label') || n.textContent.trim()), selector);
  const centres = (selector) => ui.evaluate((sel) => Array.from(document.querySelectorAll(sel)).map((n) => {
    const r = n.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  }), selector);
  const dragging = (selector) => ui.evaluate((sel) => !!document.querySelector(sel + '[data-dragging]:not([data-settling])'), selector);
  const settled = (selector) => ui.evaluate((sel) => !document.querySelector(sel + '[data-dragging], ' + sel + '[data-settling]'), selector);

  /** Press the first item, drag it past the third, and leave the button down. */
  async function dragFirstPastThird(selector) {
    const at = await centres(selector);
    assert(at.length >= 3, 'three items to drag among', at);
    await ui.mouse.move(at[0].x, at[0].y);
    await ui.mouse.down();
    await ui.mouse.move(at[0].x + 12, at[0].y, { steps: 3 });
    await ui.mouse.move(at[2].x + 8, at[2].y, { steps: 12 });
    await waitFor(() => dragging(selector), 'the item to be dragged');
    // the neighbours have made room: releasing now would move it
    const moved = await ui.evaluate((sel) => Array.from(document.querySelectorAll(sel)).filter((n) => !n.hasAttribute('data-dragging') && n.style.transform).length, selector);
    assertEqual(moved, 2, 'neighbours shifted to make room');
  }

  /**
   * Escape, delivered to the web contents that holds the keyboard focus (the
   * page of the pressed tab), which is where the OS sends a key press.
   */
  async function escapeInFocusedPage() {
    const type = await app.evaluate(({ webContents }) => {
      const focused = webContents.getFocusedWebContents();
      if (!focused) return 'none';
      focused.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
      focused.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
      return focused.getType();
    });
    assertEqual(type, 'webview', 'the web contents with the keyboard focus');
    await sleep(60);
  }

  /* ---------------------------------------------------------------- bug 3 */
  await step('favicons: a site without a favicon, and its view-source tab, log nothing in the browser UI; a real icon is shown from a data: URL', async () => {
    await d.go(base + '/plain/alpha');
    // Chromium guesses /favicon.ico for a page that names no icon; something has asked for it and got the 404.
    await waitFor(() => site.requests.includes('/favicon.ico'), 'the request for the missing /favicon.ico');
    await waitFor(() => ui.evaluate(() => window.NB.tabs.active().el.querySelector('.tab-icon').dataset.kind === 'glyph'), 'the tab to fall back to the globe glyph');
    assert(!(await ui.evaluate(() => !!window.NB.tabs.active().el.querySelector('.tab-icon img'))), 'no <img> is left pointing at the missing icon');

    await d.menuCommand('View page source');
    await d.waitForActive('view-source:' + base + '/plain/alpha');
    await sleep(600);
    assertEqual(await ui.evaluate(() => window.NB.tabs.active().el.querySelector('.tab-icon').dataset.kind), 'glyph', 'icon of the view-source tab');
    await ui.evaluate(() => window.NB.tabs.close(window.NB.tabs.activeId, { silent: true }));
    await d.waitForActive(base + '/plain/alpha');

    // The address bar suggests the page from history: its row has no dead image either.
    await ui.locator('#omnibox').click();
    await ui.locator('#omnibox-input').fill('');
    await ui.keyboard.type('plain', { delay: 5 });
    await waitFor(() => ui.evaluate(() => Array.from(document.querySelectorAll('.omni-row')).some((row) => /Plain alpha/.test(row.textContent))), 'the history suggestion for the page');
    await sleep(300);
    await d.key('Escape');
    await d.key('Escape');

    // A new tab page lists the site among its top sites.
    await ui.locator('#new-tab-btn').click();
    await d.waitForActive('nimbus://newtab/');
    await sleep(600);
    await session.drainMainErrors();
    assertEqual(JSON.stringify(seen), '[]', 'console errors, page errors and main-process errors after browsing a site without a favicon');

    // And an icon that exists still shows: fetched by main, handed over as data.
    await d.go(base + '/with-icon');
    const img = await waitFor(() => ui.evaluate(() => {
      const node = window.NB.tabs.active().el.querySelector('.tab-icon img');
      return node && node.complete && node.naturalWidth ? { src: node.src.slice(0, 22), favicon: window.NB.tabs.active().favicon } : null;
    }), 'the favicon image of a site that has one');
    assertEqual(img.src, 'data:image/png;base64,', 'the tab icon is a data: URL');
    assertEqual(img.favicon, base + '/icon.png', 'the tab still records the icon address');
    assertEqual(JSON.stringify(seen), '[]', 'console errors after showing a real icon');
  });

  /* ---------------------------------------------------------------- bug 2 */
  await step('drag: Escape and a cancelled pointer put a dragged tab back; Escape does the same for a bookmark chip', async () => {
    // tabs so far: /plain/alpha, /with-icon — make it four web pages
    for (const name of ['beta', 'gamma']) {
      await ui.locator('#new-tab-btn').click();
      await d.go(base + '/plain/' + name);
    }
    const before = (await d.tabs()).map((t) => t.url);
    assertEqual(before.length, 4, 'tab count');

    await dragFirstPastThird('#tabs .tab');
    assertEqual(await ui.evaluate(() => document.activeElement.tagName), 'WEBVIEW', 'pressing the tab moved keyboard focus into its page');
    await escapeInFocusedPage();
    await waitFor(() => settled('#tabs .tab'), 'the drag to end on Escape, with the button still down');
    await ui.mouse.up();
    await sleep(400);
    assertEqual(JSON.stringify((await d.tabs()).map((t) => t.url)), JSON.stringify(before), 'tab order after Escape during a drag');
    assertEqual(await ui.evaluate(() => Array.from(document.querySelectorAll('#tabs .tab')).filter((n) => n.style.transform).length), 0, 'no tab is left shifted');

    // The same drag, released: it does move (so the cancel above is what kept the order).
    await dragFirstPastThird('#tabs .tab');
    await ui.mouse.up();
    await waitFor(() => settled('#tabs .tab'), 'the released drag to settle');
    const movedOrder = (await d.tabs()).map((t) => t.url);
    assertEqual(JSON.stringify(movedOrder), JSON.stringify([before[1], before[2], before[0], before[3]]), 'tab order after a completed drag');

    // The system taking the pointer away (pointercancel) cancels too.
    await dragFirstPastThird('#tabs .tab');
    await ui.evaluate(() => {
      const item = document.querySelector('#tabs .tab[data-dragging]');
      item.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: 1, pointerType: 'mouse' }));
    });
    await waitFor(() => settled('#tabs .tab'), 'the drag to end on pointercancel');
    await ui.mouse.up();
    await sleep(400);
    assertEqual(JSON.stringify((await d.tabs()).map((t) => t.url)), JSON.stringify(movedOrder), 'tab order after a cancelled pointer');

    // Bookmark chips share the drag code.
    await ui.evaluate(async (origin) => {
      await window.nimbus.settings.set({ showBookmarksBar: true });
      for (const name of ['alpha', 'beta', 'gamma']) await window.nimbus.bookmarks.add({ url: origin + '/plain/' + name, title: 'Chip ' + name, favicon: '', parentId: 'bar' });
    }, base);
    await waitFor(async () => (await order('#bookmarks-bar .bm-chip')).length === 3, 'three chips in the bookmarks bar');
    const chips = await order('#bookmarks-bar .bm-chip');
    await dragFirstPastThird('#bookmarks-bar .bm-chip');
    await d.key('Escape');
    await waitFor(() => settled('#bookmarks-bar .bm-chip'), 'the chip drag to end on Escape');
    await ui.mouse.up();
    await sleep(400);
    assertEqual(JSON.stringify(await order('#bookmarks-bar .bm-chip')), JSON.stringify(chips), 'chip order after Escape during a drag');
    const stored = await ui.evaluate(() => window.nimbus.bookmarks.list().then((nodes) => nodes.filter((n) => n.parentId === 'bar').sort((a, b) => a.index - b.index).map((n) => n.title)));
    assertEqual(JSON.stringify(stored), JSON.stringify(['Chip alpha', 'Chip beta', 'Chip gamma']), 'bookmark order in the store');
  });

  /* ------------------------------------------------- icons on internal pages */
  await step('favicons: internal pages show site icons from data: URLs, ask the network for no image and log nothing when an icon is missing', async () => {
    const before = (await d.tabs()).map((t) => t.id);
    const backTo = (await d.activeTab()).id;
    await ui.evaluate(async (origin) => {
      await window.nimbus.bookmarks.add({ url: origin + '/plain/real', title: 'Icon real', favicon: origin + '/bm-icon.png', parentId: 'other' });
      await window.nimbus.bookmarks.add({ url: origin + '/plain/gone', title: 'Icon gone', favicon: origin + '/bm-missing.png', parentId: 'other' });
      await window.nimbus.bookmarks.add({ url: origin + '/plain/none', title: 'Icon none', favicon: '', parentId: 'other' });
    }, base);

    /** Every icon holder under `selector`: what it shows once it has settled (null while an <img> is still empty). */
    const icons = (page, selector) => page.evaluate((sel) => {
      const out = [];
      for (const row of document.querySelectorAll(sel)) {
        const holder = row.querySelector('.favicon, .nt-plate');
        if (!holder) continue;
        const img = holder.querySelector('img');
        if (img && !(img.complete && img.naturalWidth)) return null;
        out.push({ label: row.textContent, kind: img ? 'img' : holder.querySelector('svg') ? 'glyph' : 'letter', src: img ? img.src.slice(0, 22) : '' });
      }
      return out.length ? out : null;
    }, selector);
    /** What the document itself loaded, or still points an image at, over http(s). */
    const remote = (page) => page.evaluate(() => ({
      loaded: performance.getEntriesByType('resource').map((entry) => entry.name).filter((name) => /^https?:/i.test(name)),
      images: Array.from(document.images).map((img) => img.getAttribute('src') || '').filter((src) => /^https?:/i.test(src)),
      policy: document.querySelector('meta[http-equiv="Content-Security-Policy"]').content.replace(/^.*?(img-src[^;]*).*$/, '$1')
    }));
    const clean = JSON.stringify({ loaded: [], images: [], policy: 'img-src nimbus: data: blob:' });
    // Every request of a nimbus:// document from here on, watched from its first byte.
    const pageRequests = [];
    const note = (request) => {
      let from = '';
      try {
        from = request.frame().url();
      } catch (err) {
        from = '';
      }
      if (/^nimbus:/i.test(request.url()) || /^nimbus:/i.test(from)) pageRequests.push({ from, type: request.resourceType(), url: request.url() });
    };
    app.context().on('request', note);
    const requestsOf = (host) => pageRequests.filter((entry) => entry.from.indexOf('nimbus://' + host + '/') === 0 || entry.url.indexOf('nimbus://' + host + '/') === 0);
    const overHttp = (host) => requestsOf(host).filter((entry) => /^https?:/i.test(entry.url));

    await ui.locator('#new-tab-btn').click();
    await d.waitForActive('nimbus://newtab/');

    // History: /with-icon was recorded with its icon address; the /plain pages have none.
    const history = await d.go('nimbus://history/');
    assertEqual(await history.evaluate(() => typeof window.NimbusMockPage), 'undefined', 'history page uses the real API');
    const historyShown = () => waitFor(() => icons(history, '.history-row'), 'the icons of the history rows');
    const historyIcons = await historyShown();
    const withIcon = historyIcons.filter((icon) => /With icon/.test(icon.label));
    assert(withIcon.length >= 1 && withIcon.every((icon) => icon.kind === 'img' && icon.src === 'data:image/png;base64,'), 'the history row of a site with an icon shows it from a data: URL', historyIcons);
    const plain = historyIcons.filter((icon) => /Plain /.test(icon.label));
    assert(plain.length >= 1 && plain.every((icon) => icon.kind === 'glyph'), 'history rows of pages without an icon show the globe glyph', historyIcons);
    assertEqual(JSON.stringify(await remote(history)), clean, 'http(s) loads of the history page');
    assert(requestsOf('history').some((entry) => /^nimbus:\/\/history\/history\.js/.test(entry.url)), 'the requests of the history page are being watched', pageRequests);
    assertEqual(JSON.stringify(overHttp('history')), '[]', 'http(s) requests of the history page');

    // Bookmarks: one real icon, one address that answers 404, one bookmark without an icon.
    const bookmarks = await d.go('nimbus://bookmarks/');
    const bookmarksShown = async () => {
      await bookmarks.locator('.bm-tree-folder[data-id="other"]').click();
      return waitFor(async () => {
        const list = await icons(bookmarks, '.bm-row');
        return list && list.length === 3 && list.every((icon) => /^Icon /.test(icon.label)) ? list : null;
      }, 'the icons of the three bookmark rows');
    };
    const bookmarkIcons = await bookmarksShown();
    const iconOf = (word) => bookmarkIcons.find((icon) => icon.label.indexOf('Icon ' + word) === 0);
    assertEqual(JSON.stringify([iconOf('real').kind, iconOf('real').src]), JSON.stringify(['img', 'data:image/png;base64,']), 'a bookmark with an icon shows it from a data: URL');
    assertEqual(iconOf('gone').kind, 'glyph', 'a bookmark whose icon address answers 404 shows the globe glyph');
    assertEqual(iconOf('none').kind, 'glyph', 'a bookmark without an icon shows the globe glyph');
    assertEqual(JSON.stringify(await remote(bookmarks)), clean, 'http(s) loads of the bookmarks page');
    assert(requestsOf('bookmarks').some((entry) => /^nimbus:\/\/bookmarks\/bookmarks\.js/.test(entry.url)), 'the requests of the bookmarks page are being watched', pageRequests);
    assertEqual(JSON.stringify(overHttp('bookmarks')), '[]', 'http(s) requests of the bookmarks page');

    // The new tab page (top sites) follows the same rule.
    const newtab = await d.go('nimbus://newtab/');
    await waitFor(() => newtab.evaluate(() => document.querySelectorAll('.nt-tile').length > 0), 'tiles on the new tab page');
    await sleep(400);
    assertEqual(JSON.stringify(await remote(newtab)), clean, 'http(s) loads of the new tab page');
    assertEqual(JSON.stringify(overHttp('newtab')), '[]', 'http(s) requests of the new tab page');
    app.context().off('request', note);

    // The icons were asked for by main (once each: the pages share its answers), never as an image of a document.
    const asked = (path) => site.fetches.filter((entry) => entry.path === path);
    assertEqual(asked('/bm-icon.png').length, 1, 'requests for the bookmark icon');
    assertEqual(asked('/bm-missing.png').length, 1, 'requests for the missing bookmark icon');
    assertEqual(JSON.stringify(site.fetches.filter((entry) => /^\/bm-/.test(entry.path) && (entry.dest === 'image' || entry.referer))), '[]', 'bookmark icons requested as an image or with a referrer');

    await ui.evaluate(() => window.NB.tabs.close(window.NB.tabs.activeId, { silent: true }));
    await ui.evaluate((id) => window.NB.tabs.activate(id), backTo);
    assertEqual(JSON.stringify((await d.tabs()).map((t) => t.id)), JSON.stringify(before), 'the tabs are as they were');
    await session.drainMainErrors();
    assertEqual(JSON.stringify(seen), '[]', 'console errors, page errors and main-process errors after showing icons on internal pages');
  });

  /* ---------------------------------------------------------------- bug 1 */
  const name = 'shortcut: a real Ctrl+M key press mutes the tab, a second one unmutes it, and the window is not minimised';
  const reason = xtestUnavailable();
  if (reason) {
    console.log('  SKIP  ' + name + '\n        not run: ' + reason);
  } else {
    await step(name, async () => {
      const win = await app.browserWindow(ui);
      await win.evaluate((browserWindow) => {
        browserWindow.setPosition(0, 0);
        browserWindow.show();
        browserWindow.focus();
      });
      // A real click in the page gives the window and the page the keyboard, as a person would have it.
      const bounds = await win.evaluate((browserWindow) => browserWindow.getContentBounds());
      const point = await ui.evaluate(() => {
        const rect = document.getElementById('content').getBoundingClientRect();
        return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height * 0.75) };
      });
      xinput('move:' + (bounds.x + point.x) + ',' + (bounds.y + point.y), 'click:1');
      await waitFor(() => ui.evaluate(() => document.activeElement.tagName === 'WEBVIEW'), 'the page to have the keyboard focus');
      const muted = () => ui.evaluate(() => {
        const tab = window.NB.tabs.active();
        return { state: !!tab.muted, engine: tab.webview.isAudioMuted(), flag: tab.el.hasAttribute('data-muted') };
      });
      assertEqual(JSON.stringify(await muted()), JSON.stringify({ state: false, engine: false, flag: false }), 'not muted to begin with');

      xinput('key:ctrl+m');
      await waitFor(async () => (await muted()).state, 'Ctrl+M to mute the tab', { timeout: 4000 });
      assertEqual(JSON.stringify(await muted()), JSON.stringify({ state: true, engine: true, flag: true }), 'muted after Ctrl+M');
      assertEqual(await win.evaluate((browserWindow) => browserWindow.isMinimized()), false, 'the window is not minimised');

      xinput('key:ctrl+m');
      await waitFor(async () => !(await muted()).state, 'a second Ctrl+M to unmute the tab', { timeout: 4000 });
      assertEqual(JSON.stringify(await muted()), JSON.stringify({ state: false, engine: false, flag: false }), 'unmuted after the second Ctrl+M');
    });
  }

  await session.close();
  await site.close();
  // Anything this instance logged also counts in the run-wide check.
  for (const problem of seen) problems.push(problem);
}

module.exports = { run };
