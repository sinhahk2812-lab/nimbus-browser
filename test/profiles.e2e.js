'use strict';

/**
 * End-to-end steps for profiles and profile cloning (FEATURES_SPEC F1.13,
 * F2.7). Called from test/e2e.js with the app already running on the main
 * test profile; relaunches the app several times and returns the session
 * that is still running at the end.
 *
 * Everything is driven through the real UI and the real IPC. Two things
 * cannot be done from outside and are done inside the main process instead:
 *   - calling an IPC handler with a sender that is not allowed to use it
 *     (the handler Electron registered is invoked with the real webContents
 *     and its real main frame, so the sender check runs unmodified);
 *   - slowing down or breaking fs.promises.copyFile, to hold a clone job in
 *     its "copying" phase and to make one fail.
 */

const fs = require('fs');
const path = require('path');
const { sleep, waitFor, assert, assertEqual, tempDir, ROOT } = require('./lib');

const ACCENTS = ['rain', 'sky', 'storm', 'dawn', 'ember', 'moss'];
const COLLECTIONS = ['settings', 'bookmarks', 'history', 'downloads', 'shortcuts', 'session', 'permissions'];

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

/* ------------------------------------------------------------------------ *
 * Plain-Node checks of the registry and the migration (no app running)
 * ------------------------------------------------------------------------ */

function legacyFiles(dir, accent) {
  writeJson(path.join(dir, 'settings.json'), { theme: 'dark', accent, density: 'compact' });
  writeJson(path.join(dir, 'bookmarks.json'), {
    version: 1,
    nodes: [{ id: 'legacy1', type: 'bookmark', title: 'Legacy Bookmark', url: 'http://legacy.example/', favicon: '', createdAt: 1, parentId: 'bar', index: 0 }]
  });
  writeJson(path.join(dir, 'history.json'), {
    version: 1,
    entries: [{ id: 'legacyh1', url: 'http://legacy.example/visited', title: 'Legacy Visit', favicon: '', lastVisit: Date.now() - 60000, visitCount: 3 }]
  });
}

function unitChecks(scratchDirs) {
  const profiles = require(path.join(ROOT, 'src', 'main', 'profiles.js'));
  const make = () => {
    const dir = tempDir('nimbus-e2e-migrate-');
    scratchDirs.push(dir);
    return dir;
  };
  const rootJson = (dir) => fs.readdirSync(dir).filter((name) => /\.json$/.test(name)).sort();

  // fresh install
  let dir = make();
  let registry = profiles.migrate(dir);
  assertEqual(JSON.stringify(registry.profiles.map((p) => [p.id, p.name, p.accent, p.glyph])), JSON.stringify([['default', 'Personal', 'rain', 'initial']]), 'fresh install: one profile');
  assertEqual(registry.lastUsedId, 'default', 'fresh install: lastUsedId');
  assertEqual(registry.askAtStartup, false, 'fresh install: askAtStartup');
  assert(fs.statSync(path.join(dir, 'profiles', 'default')).isDirectory(), 'fresh install: profiles/default exists');
  assertEqual(JSON.stringify(readJson(path.join(dir, 'profiles.json'))), JSON.stringify(registry), 'fresh install: the registry on disk is what migrate returned');

  // legacy data directory
  dir = make();
  legacyFiles(dir, 'ember');
  fs.writeFileSync(path.join(dir, 'settings.json.tmp'), 'stale');
  fs.writeFileSync(path.join(dir, 'history.corrupt-123.json'), 'kept');
  const bookmarksBefore = fs.readFileSync(path.join(dir, 'bookmarks.json'), 'utf8');
  registry = profiles.migrate(dir);
  assertEqual(registry.profiles.length, 1, 'legacy: one profile');
  assertEqual(registry.profiles[0].accent, 'ember', 'legacy: the accent is read from the old settings');
  assertEqual(JSON.stringify(rootJson(dir)), JSON.stringify(['history.corrupt-123.json', 'profiles.json']), 'legacy: no collection is left in the root (corrupt backups stay)');
  assert(!fs.existsSync(path.join(dir, 'settings.json.tmp')), 'legacy: stale .tmp files are removed');
  assertEqual(fs.readFileSync(path.join(dir, 'profiles', 'default', 'bookmarks.json'), 'utf8'), bookmarksBefore, 'legacy: bookmarks moved byte for byte');
  for (const name of ['settings', 'bookmarks', 'history']) assert(fs.existsSync(path.join(dir, 'profiles', 'default', name + '.json')), 'legacy: ' + name + '.json is in profiles/default');
  // second run: nothing to do, nothing changes
  const registryText = fs.readFileSync(path.join(dir, 'profiles.json'), 'utf8');
  const registryMtime = fs.statSync(path.join(dir, 'profiles.json')).mtimeMs;
  profiles.migrate(dir);
  assertEqual(fs.readFileSync(path.join(dir, 'profiles.json'), 'utf8'), registryText, 'second run: the registry is unchanged');
  assertEqual(fs.statSync(path.join(dir, 'profiles.json')).mtimeMs, registryMtime, 'second run: the registry is not rewritten');
  assertEqual(fs.readFileSync(path.join(dir, 'profiles', 'default', 'bookmarks.json'), 'utf8'), bookmarksBefore, 'second run: data kept');

  // interrupted between moving the files and writing the registry
  dir = make();
  legacyFiles(dir, 'moss');
  fs.mkdirSync(path.join(dir, 'profiles', 'default'), { recursive: true });
  fs.renameSync(path.join(dir, 'settings.json'), path.join(dir, 'profiles', 'default', 'settings.json'));
  registry = profiles.migrate(dir);
  assertEqual(JSON.stringify(registry.profiles.map((p) => [p.id, p.name, p.accent])), JSON.stringify([['default', 'Personal', 'moss']]), 'half-migrated: same end state');
  assertEqual(JSON.stringify(rootJson(dir)), JSON.stringify(['profiles.json']), 'half-migrated: the remaining files were moved');
  assertEqual(JSON.stringify(fs.readdirSync(path.join(dir, 'profiles', 'default')).sort()), JSON.stringify(['bookmarks.json', 'history.json', 'settings.json']), 'half-migrated: all three files are in profiles/default');

  // interrupted run followed by a fresh write in the root: both copies exist
  dir = make();
  legacyFiles(dir, 'sky');
  writeJson(path.join(dir, 'profiles', 'default', 'bookmarks.json'), { version: 1, nodes: [] });
  profiles.migrate(dir);
  assertEqual(fs.readFileSync(path.join(dir, 'profiles', 'default', 'bookmarks.json'), 'utf8'), JSON.stringify({ version: 1, nodes: [] }), 'both exist: the profile copy wins');
  assert(/Legacy Bookmark/.test(fs.readFileSync(path.join(dir, 'bookmarks.pre-profiles.json'), 'utf8')), 'both exist: the root file is kept as bookmarks.pre-profiles.json');

  // corrupt registry: moved aside, rebuilt from the directories, nothing orphaned
  dir = make();
  writeJson(path.join(dir, 'profiles', 'default', 'settings.json'), { accent: 'dawn' });
  writeJson(path.join(dir, 'profiles', 'p0a0a0a0a', 'bookmarks.json'), { version: 1, nodes: [] });
  fs.mkdirSync(path.join(dir, 'Partitions', 'nimbus-p0a0a0a0a'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'profiles.json'), '{ not json');
  registry = profiles.migrate(dir);
  assertEqual(JSON.stringify(registry.profiles.map((p) => [p.id, p.name, p.accent])), JSON.stringify([['default', 'Personal', 'dawn'], ['p0a0a0a0a', 'Profile 2', 'rain']]), 'corrupt registry: rebuilt');
  assert(fs.readdirSync(dir).some((name) => /^profiles\.corrupt-\d+\.json$/.test(name)), 'corrupt registry: moved aside');
  assert(fs.existsSync(path.join(dir, 'profiles', 'p0a0a0a0a', 'bookmarks.json')) && fs.existsSync(path.join(dir, 'Partitions', 'nimbus-p0a0a0a0a')), 'corrupt registry: no profile data is removed');

  // house-keeping
  dir = make();
  profiles.migrate(dir);
  const reg = readJson(path.join(dir, 'profiles.json'));
  reg.pendingDeletes = ['nimbus-p11111111', '../evil', 'nimbus'];
  reg.lastUsedId = 'p99999999';
  fs.writeFileSync(path.join(dir, 'profiles.json'), JSON.stringify(reg));
  for (const rel of ['profiles/.clone-deadbeef/store', 'profiles/p22222222', 'profiles/notes', 'Partitions/nimbus-p11111111', 'Partitions/nimbus-p33333333', 'Partitions/nimbus', 'Partitions/other-thing', 'evil']) {
    fs.mkdirSync(path.join(dir, rel), { recursive: true });
    fs.writeFileSync(path.join(dir, rel, 'file.txt'), 'x');
  }
  registry = profiles.migrate(dir);
  const gone = ['profiles/.clone-deadbeef', 'profiles/p22222222', 'Partitions/nimbus-p11111111', 'Partitions/nimbus-p33333333'];
  const kept = ['profiles/notes/file.txt', 'Partitions/nimbus/file.txt', 'Partitions/other-thing/file.txt', 'evil/file.txt', 'profiles/default'];
  for (const rel of gone) assert(!fs.existsSync(path.join(dir, rel)), 'house-keeping removes ' + rel);
  for (const rel of kept) assert(fs.existsSync(path.join(dir, rel)), 'house-keeping keeps ' + rel);
  assertEqual(JSON.stringify(registry.pendingDeletes), '[]', 'house-keeping clears pendingDeletes');
  assertEqual(registry.lastUsedId, 'default', 'house-keeping repairs lastUsedId');

  // names
  assertEqual(JSON.stringify(profiles.cleanName('  Work  ')), JSON.stringify({ ok: true, name: 'Work' }), 'names are trimmed');
  assertEqual(profiles.cleanName('   ').error, 'name-empty', 'blank names are refused');
  assertEqual(profiles.cleanName('x'.repeat(33)).error, 'invalid', '33 characters are refused');
  assertEqual(profiles.cleanName('x'.repeat(32)).ok, true, '32 characters are accepted');
  assertEqual(profiles.cleanName('a\u0007b').error, 'invalid', 'control characters are refused');
  assertEqual(profiles.nameTaken([{ id: 'default', name: 'Personal' }], 'PERSONAL', null), true, 'names are compared without case');
  assertEqual(profiles.partitionFor('default'), 'persist:nimbus', 'the default profile keeps persist:nimbus');
  assertEqual(profiles.partitionFor('pabcdef01'), 'persist:nimbus-pabcdef01', 'other profiles get persist:nimbus-<id>');
}

/* ------------------------------------------------------------------------ *
 * Helpers for the running app
 * ------------------------------------------------------------------------ */

function chipState(page) {
  return page.evaluate(() => {
    const chip = document.getElementById('profile-chip');
    const label = chip.querySelector('.profile-chip-label');
    const avatar = chip.querySelector('.profile-avatar');
    const box = avatar.getBoundingClientRect();
    const style = getComputedStyle(chip);
    return {
      first: document.getElementById('tabstrip').firstElementChild === chip,
      beforeBadge: chip.nextElementSibling && chip.nextElementSibling.id,
      aria: chip.getAttribute('aria-label'),
      title: chip.title,
      expanded: chip.getAttribute('aria-expanded'),
      haspopup: chip.getAttribute('aria-haspopup'),
      region: style.getPropertyValue('-webkit-app-region') || style.webkitAppRegion,
      compact: chip.getAttribute('data-compact'),
      labelShown: !label.hidden && label.getBoundingClientRect().width > 0,
      labelText: label.textContent,
      avatarText: avatar.textContent,
      avatarIcon: (avatar.querySelector('.icon') || { getAttribute: () => null }).getAttribute('data-icon'),
      avatarAccent: avatar.getAttribute('data-accent'),
      avatarSize: [Math.round(box.width), Math.round(box.height)],
      avatarHidden: avatar.getAttribute('aria-hidden'),
      width: Math.round(chip.getBoundingClientRect().width),
      visible: chip.getBoundingClientRect().width > 0 && style.visibility !== 'hidden',
      windowTitle: document.title,
      accent: document.documentElement.getAttribute('data-accent'),
      density: document.documentElement.getAttribute('data-density')
    };
  });
}

module.exports.unitChecks = unitChecks;

/**
 * Start-up from a data directory written before profiles existed.
 */
module.exports.migrationRun = async function migrationRun(env) {
  const { step, launch, makeDriver, problems, scratchDirs } = env;
  const dir = tempDir('nimbus-e2e-legacy-');
  scratchDirs.push(dir);
  legacyFiles(dir, 'ember');
  // leftovers the start-up house-keeping must remove, and things it must not touch
  for (const rel of ['profiles/.clone-deadbeef/store', 'Partitions/nimbus-p00000000', 'Partitions/nimbus', 'Partitions/unrelated']) {
    fs.mkdirSync(path.join(dir, rel), { recursive: true });
    fs.writeFileSync(path.join(dir, rel, 'marker.txt'), 'x');
  }

  await step('profiles: a pre-profiles data directory becomes the profile "Personal" without losing anything', async () => {
    const session = await launch({ userDataDir: dir, problems });
    try {
      const ui = session.ui;
      const registry = readJson(path.join(dir, 'profiles.json'));
      assertEqual(JSON.stringify(registry.profiles.map((p) => [p.id, p.name, p.accent, p.glyph])), JSON.stringify([['default', 'Personal', 'ember', 'initial']]), 'the registry after the first start');
      for (const name of COLLECTIONS) assert(!fs.existsSync(path.join(dir, name + '.json')), name + '.json is no longer in the root');
      for (const name of ['settings', 'bookmarks', 'history']) assert(fs.existsSync(path.join(dir, 'profiles', 'default', name + '.json')), name + '.json is in profiles/default');
      const bookmarks = await ui.evaluate(() => window.nimbus.bookmarks.list());
      assert(bookmarks.some((node) => node.title === 'Legacy Bookmark' && node.url === 'http://legacy.example/'), 'the old bookmark is listed', bookmarks.map((n) => n.title));
      await waitFor(() => ui.evaluate(() => Array.from(document.querySelectorAll('#bookmarks-bar .bm-chip-title')).some((n) => n.textContent === 'Legacy Bookmark')), 'the old bookmark in the bookmarks bar');
      const history = await ui.evaluate(() => window.nimbus.history.search({ query: 'legacy', limit: 10 }));
      assertEqual(JSON.stringify(history.map((entry) => [entry.url, entry.visitCount])), JSON.stringify([['http://legacy.example/visited', 3]]), 'the old history is searchable');
      const chip = await chipState(ui);
      assertEqual(chip.accent, 'ember', 'the window keeps the old accent');
      assertEqual(chip.density, 'compact', 'the window keeps the old density');
      assertEqual(chip.aria, 'Profile: Personal. Switch or manage profiles', 'the chip names the migrated profile');
      assertEqual(chip.labelShown, false, 'one profile: nothing looks different but a small avatar');
      assertEqual(JSON.stringify(chip.avatarSize), JSON.stringify([20, 20]), 'compact density: the avatar is 20 px');
      // history page really shows it
      const d = makeDriver(session.app, ui);
      await d.menuCommand('Show history');
      const page = await d.waitForActive('nimbus://history/');
      await waitFor(() => page.evaluate(() => /Legacy Visit/.test(document.body.textContent)), 'the old visit on nimbus://history/');
      assert(await page.evaluate(() => !!document.querySelector('.nav-item[href="nimbus://profiles/"]')), 'the sidebar of the history page links to Profiles');
      // house-keeping
      assert(!fs.existsSync(path.join(dir, 'profiles', '.clone-deadbeef')), 'the abandoned clone directory is gone');
      assert(!fs.existsSync(path.join(dir, 'Partitions', 'nimbus-p00000000')), 'the unregistered partition is gone');
      assert(fs.existsSync(path.join(dir, 'Partitions', 'nimbus', 'marker.txt')), 'Partitions/nimbus is untouched');
      assert(fs.existsSync(path.join(dir, 'Partitions', 'unrelated', 'marker.txt')), 'unrelated directories are untouched');
    } finally {
      await session.close();
    }
  });

  await step('profiles: the second start performs no migration and keeps all data', async () => {
    const registryBefore = fs.readFileSync(path.join(dir, 'profiles.json'), 'utf8');
    const session = await launch({ userDataDir: dir, problems });
    try {
      assertEqual(fs.readFileSync(path.join(dir, 'profiles.json'), 'utf8'), registryBefore, 'the registry is unchanged');
      const bookmarks = await session.ui.evaluate(() => window.nimbus.bookmarks.list());
      assert(bookmarks.some((node) => node.title === 'Legacy Bookmark'), 'the bookmark is still there');
      const history = await session.ui.evaluate(() => window.nimbus.history.search({ query: 'legacy', limit: 10 }));
      assertEqual(history.length, 1, 'the history is still there');
      assertEqual(fs.readdirSync(dir).filter((name) => /\.pre-profiles/.test(name)).length, 0, 'nothing was set aside');
    } finally {
      await session.close();
    }
  });
};

/**
 * The profile and cloning acceptance steps on the main test profile.
 */
module.exports.run = async function run(env) {
  const { step, launch, makeDriver, userDataDir, base, server, problems } = env;
  let session = env.session;
  let app = session.app;
  let ui = session.ui;
  let d = makeDriver(app, ui);

  const registry = () => readJson(path.join(userDataDir, 'profiles.json'));
  const onDisk = (...parts) => fs.existsSync(path.join(userDataDir, ...parts));
  const idOf = (name) => {
    const hit = registry().profiles.find((profile) => profile.name === name);
    if (!hit) throw new Error('no profile named ' + name + ' in the registry');
    return hit.id;
  };
  const windowCount = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
  const windowTitles = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.getTitle()));
  /**
   * A window's page is destroyed a moment before the window itself leaves
   * main's list, so `page.isClosed()` alone is too early for counting windows:
   * the Profiles window may still be counted then.
   */
  const profilesWindowGone = () => waitFor(async () => (await windowTitles()).indexOf('Nimbus profiles') === -1, 'the Profiles window to be gone from main\'s window list');
  const setWidth = async (page, width) => {
    const win = await app.browserWindow(page);
    await win.evaluate((browserWindow, w) => browserWindow.setSize(w, 820), width);
    await waitFor(() => page.evaluate((w) => window.innerWidth === w, width), 'the window to be ' + width + ' px wide');
    await sleep(350);
  };
  const ready = (guest) => waitFor(() => guest.evaluate(() => document.documentElement.getAttribute('data-ready') === '1'), 'the probe page to finish');
  /** What the test site sees in a window: the cookie it received, localStorage, IndexedDB. */
  const account = async (page) => {
    const guest = await d.go(base + '/account', page);
    await ready(guest);
    return guest.evaluate(() => ({ cookie: document.getElementById('cookie').textContent, ls: document.getElementById('ls').textContent, idb: document.getElementById('idb').textContent }));
  };
  const signIn = async (who, page) => {
    const guest = await d.go(base + '/sign-in?as=' + who, page);
    await ready(guest);
  };
  const profilesPage = async (page) => {
    await page.evaluate(() => window.NB.commands.run('open-profiles'));
    const guest = await d.waitForActive('nimbus://profiles/', page);
    await waitFor(() => guest.evaluate(() => document.querySelectorAll('#grid .profile-card').length > 0), 'the profile cards');
    return guest;
  };
  const card = (guest, name) => guest.locator('.profile-card').filter({ has: guest.locator('.profile-name', { hasText: new RegExp('^' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$') }) });
  const cardNames = (guest) => guest.evaluate(() => Array.from(document.querySelectorAll('#grid .profile-name')).map((n) => n.textContent));
  const openCardMenu = async (guest, name) => {
    await card(guest, name).locator('.icon-btn').click();
    await guest.locator('.menu[role="menu"]').waitFor();
  };
  const menuRow = (guest, label) => guest.locator('.menu[role="menu"] .menu-item', { hasText: label });
  /**
   * Click a control of the stand-alone Profiles window that makes the window
   * close itself (it closes as soon as main has answered the page). Playwright
   * is sometimes still finishing the click when the page goes away and then
   * rejects it although it was delivered; only that is accepted here, and the
   * caller goes on to wait for what the click was for.
   */
  const clickClosing = async (page, locator) => {
    try {
      await locator.click();
    } catch (err) {
      if (!page.isClosed()) throw err;
    }
  };
  const toastText = (guest) => guest.evaluate(() => { const node = document.querySelector('.toast .toast-text'); return node ? node.textContent : ''; });
  const waitToast = (guest, textWanted, timeout) => waitFor(async () => (await toastText(guest)) === textWanted, 'the toast ' + JSON.stringify(textWanted), { timeout: timeout || 10000 });
  const dialogTitle = (guest) => guest.evaluate(() => { const node = document.querySelector('dialog[open] .dialog-title'); return node ? node.textContent : null; });
  const noDialog = (guest) => waitFor(async () => (await dialogTitle(guest)) === null, 'the dialog to close');
  const bookmarkTitles = async (page) => (await page.evaluate(() => window.nimbus.bookmarks.list())).filter((node) => node.type === 'bookmark').map((node) => node.title);
  const historyUrls = async (page) => (await page.evaluate(() => window.nimbus.history.search({ query: '', limit: 500 }))).map((entry) => entry.url);
  const listDirs = (...parts) => {
    try {
      return fs.readdirSync(path.join(userDataDir, ...parts)).sort();
    } catch (err) {
      return [];
    }
  };
  /** Delay (or break) every file copy of the clone job, inside the main process. */
  const patchCopy = (mode, delay) => app.evaluate((electron, input) => {
    const fsMain = process.mainModule.require('fs');
    if (!global.__nimbusRealCopyFile) global.__nimbusRealCopyFile = fsMain.promises.copyFile;
    const real = global.__nimbusRealCopyFile;
    if (input.mode === 'restore') {
      fsMain.promises.copyFile = real;
    } else if (input.mode === 'slow') {
      fsMain.promises.copyFile = (...args) => new Promise((resolve) => setTimeout(resolve, input.delay)).then(() => real.apply(fsMain.promises, args));
    } else {
      // The third copy fails the way a dying disk does.
      let calls = 0;
      fsMain.promises.copyFile = (...args) => {
        calls += 1;
        if (calls >= 3) return Promise.reject(Object.assign(new Error('EIO: i/o error, copyfile'), { code: 'EIO' }));
        return real.apply(fsMain.promises, args);
      };
    }
    return true;
  }, { mode, delay: delay || 0 });
  /** Call a registered invoke handler as if `contentsId`'s main frame had sent the message. */
  const invokeAs = (contentsId, channel, args) => app.evaluate(async ({ ipcMain, webContents }, input) => {
    const handler = ipcMain._invokeHandlers.get(input.channel);
    if (!handler) return { missing: true };
    const sender = webContents.fromId(input.contentsId);
    try {
      return { value: await handler({ sender, senderFrame: sender.mainFrame }, ...input.args) };
    } catch (err) {
      return { rejected: String(err && err.message) };
    }
  }, { contentsId, channel, args: args || [] });
  const contentsIdOf = async (page) => {
    const win = await app.browserWindow(page);
    return win.evaluate((browserWindow) => browserWindow.webContents.id);
  };
  const guestContentsId = (page) => page.evaluate(() => window.NB.tabs.active().webview.getWebContentsId());

  const ids = {};
  const personalAccent = registry().profiles[0].accent;

  /* ====================================================================
   * One profile
   * ================================================================== */
  await step('profiles: every window has the profile chip; with one profile it is an avatar only', async () => {
    const reg = registry();
    assertEqual(JSON.stringify(reg.profiles.map((p) => [p.id, p.name])), JSON.stringify([['default', 'Personal']]), 'the registry of a first-run data directory');
    for (const name of COLLECTIONS) assert(!onDisk(name + '.json'), name + '.json is not in the user-data root');
    await setWidth(ui, 1280);
    const wide = await chipState(ui);
    assertEqual(wide.first, true, 'the chip is the first element of #tabstrip');
    assertEqual(wide.beforeBadge, 'private-badge', 'the chip sits before the private badge');
    assertEqual(wide.aria, 'Profile: Personal. Switch or manage profiles', 'accessible name');
    assertEqual(wide.title, 'Personal – switch profile (Ctrl+Shift+M)', 'tooltip with the shortcut');
    assertEqual(wide.haspopup, 'menu', 'aria-haspopup');
    assertEqual(wide.region, 'no-drag', 'the chip is not part of the drag region');
    assertEqual(wide.labelShown, false, 'no label at 1280 px with one profile');
    assertEqual(wide.avatarText, 'P', 'the avatar shows the initial');
    assertEqual(wide.avatarAccent, personalAccent, 'the avatar ring is the profile colour');
    assertEqual(wide.avatarHidden, 'true', 'the avatar is decorative');
    assertEqual(JSON.stringify(wide.avatarSize), JSON.stringify([22, 22]), 'small avatar size');
    assert(!/Personal/.test(wide.windowTitle), 'the window title is unchanged with one profile', wide.windowTitle);
    await setWidth(ui, 800);
    assertEqual((await chipState(ui)).labelShown, false, 'no label at 800 px either');
    await setWidth(ui, 1280);
    const boot = await ui.evaluate(() => ({ partition: window.nimbus.bootstrap.partition, profile: window.nimbus.bootstrap.profile, count: window.nimbus.bootstrap.profileCount, api: Object.keys(window.nimbus.profiles).sort() }));
    assertEqual(boot.partition, 'persist:nimbus', 'the default profile keeps the partition persist:nimbus');
    assertEqual(JSON.stringify(boot.profile), JSON.stringify({ id: 'default', name: 'Personal', accent: personalAccent, glyph: 'initial' }), 'bootstrap.profile');
    assertEqual(boot.count, 1, 'bootstrap.profileCount');
    assertEqual(JSON.stringify(boot.api), JSON.stringify(['list', 'onChange', 'open']), 'the browser UI can only list and open profiles');
  });

  await step('profiles: the "Profiles…" command (Ctrl+Shift+M) opens the profile menu; Escape returns focus to the chip', async () => {
    const accelerator = await app.evaluate(({ Menu }) => {
      const find = (items) => {
        for (const item of items) {
          if (item.label === 'Profiles…') return item.accelerator;
          const inner = item.submenu ? find(item.submenu.items) : null;
          if (inner) return inner;
        }
        return null;
      };
      return find(Menu.getApplicationMenu().items);
    });
    assertEqual(accelerator, 'CmdOrCtrl+Shift+M', 'the application menu binds Ctrl+Shift+M');
    await ui.evaluate(() => window.NB.tabs.focusPage());
    await d.menuCommand('Profiles…');
    await waitFor(() => d.popoverOpen('profile-menu'), 'the profile menu');
    const menu = await ui.evaluate(() => {
      const el = document.querySelector('.menu.menu-profiles');
      const head = el.querySelector('.menu-profile-head');
      return {
        role: el.getAttribute('role'),
        label: el.getAttribute('aria-label'),
        headRole: head.getAttribute('role'),
        headLabel: head.getAttribute('aria-label'),
        name: head.querySelector('.menu-profile-name').textContent,
        caption: head.querySelector('.menu-profile-caption').textContent,
        rows: Array.from(el.querySelectorAll('.menu-row')).map((row) => row.textContent),
        focus: document.activeElement.textContent,
        focusIsRow: document.activeElement.classList.contains('menu-row'),
        expanded: document.getElementById('profile-chip').getAttribute('aria-expanded')
      };
    });
    assertEqual(menu.role + '/' + menu.label, 'menu/Profiles', 'menu role and name');
    assertEqual(menu.headRole + '/' + menu.headLabel, 'group/Current profile', 'the header is a labelled group, not a menu item');
    assertEqual(menu.name + '/' + menu.caption, 'Personal/This window', 'the header names this window\'s profile');
    assertEqual(JSON.stringify(menu.rows), JSON.stringify(['Add profile…', 'Manage profiles']), 'rows with a single profile');
    assertEqual(menu.focusIsRow && menu.focus, 'Add profile…', 'focus starts on the first enabled row');
    assertEqual(menu.expanded, 'true', 'the chip reports the open menu');
    await ui.keyboard.press('ArrowDown');
    assertEqual(await ui.evaluate(() => document.activeElement.textContent), 'Manage profiles', 'ArrowDown moves to the next row');
    await ui.keyboard.press('ArrowDown');
    assertEqual(await ui.evaluate(() => document.activeElement.textContent), 'Add profile…', 'the arrows wrap and skip the header');
    await d.key('Escape');
    await waitFor(async () => !(await d.popoverOpen('profile-menu')), 'the menu to close');
    assertEqual(await ui.evaluate(() => document.activeElement.id), 'profile-chip', 'focus returns to the chip');
    assertEqual((await chipState(ui)).expanded, 'false', 'aria-expanded is reset');
  });

  await step('profiles page: one card; the only profile cannot be deleted and "ask at startup" is off limits', async () => {
    await ui.locator('#btn-menu').click();
    await waitFor(() => d.popoverOpen('app-menu'), 'the app menu');
    await ui.locator('.menu-row', { hasText: /^Profiles$/ }).click();
    const page = await d.waitForActive('nimbus://profiles/');
    await waitFor(() => page.evaluate(() => document.querySelectorAll('#grid .profile-card').length === 1), 'one profile card');
    const view = await page.evaluate(() => {
      const cardNode = document.querySelector('.profile-card');
      const sw = document.getElementById('ask-switch');
      return {
        title: document.title,
        heading: document.querySelector('.page-header h1').textContent,
        current: document.querySelector('.nav-item[aria-current="page"]').textContent.trim(),
        nav: Array.from(document.querySelectorAll('.nav-item')).map((n) => n.textContent.trim()),
        name: cardNode.querySelector('.profile-name').textContent,
        badge: !cardNode.querySelector('.profile-badge').hidden && cardNode.querySelector('.profile-badge').textContent,
        status: cardNode.querySelector('.profile-status').textContent,
        button: cardNode.querySelector('.profile-card-footer .btn').textContent,
        more: cardNode.querySelector('.icon-btn').getAttribute('aria-label'),
        avatar: cardNode.querySelector('.profile-avatar').getAttribute('data-size') + '/' + cardNode.querySelector('.profile-avatar').textContent,
        switchDisabled: sw.disabled,
        switchRole: sw.getAttribute('role'),
        switchOn: sw.getAttribute('aria-checked'),
        desc: document.getElementById('ask-desc').textContent,
        pageApi: Object.keys(window.nimbusPage.profiles).sort(),
        bootProfile: window.nimbusPage.bootstrap.profile,
        bootPicker: window.nimbusPage.bootstrap.picker
      };
    });
    assertEqual(view.title + '/' + view.heading, 'Profiles/Profiles', 'document title and heading');
    assertEqual(view.current, 'Profiles', 'the sidebar marks Profiles as the current page');
    assertEqual(JSON.stringify(view.nav), JSON.stringify(['Bookmarks', 'History', 'Downloads', 'Passwords', 'Extensions', 'Profiles', 'Settings']), 'sidebar order');
    assertEqual(view.name, 'Personal', 'card name');
    assertEqual(view.badge, 'This profile', 'badge on the card of this tab\'s profile');
    assertEqual(view.status, 'Open in 1 window', 'status line');
    assertEqual(view.button, 'New window', 'footer button of the current profile');
    assertEqual(view.more, 'Options for Personal', 'the options button is named after the profile');
    assertEqual(view.avatar, 'lg/P', 'large avatar with the initial');
    assertEqual(view.switchRole + '/' + view.switchDisabled + '/' + view.switchOn, 'switch/true/false', 'the start-up switch is disabled with one profile');
    assertEqual(view.desc, 'Add a second profile to use this.', 'the start-up description explains why');
    assertEqual(JSON.stringify(view.bootProfile), JSON.stringify({ id: 'default', name: 'Personal', accent: personalAccent, glyph: 'initial' }), 'nimbusPage.bootstrap.profile');
    assertEqual(view.bootPicker, false, 'nimbusPage.bootstrap.picker');
    assertEqual(JSON.stringify(view.pageApi), JSON.stringify(['cancelClone', 'clone', 'create', 'list', 'onChange', 'onCloneProgress', 'open', 'remove', 'setAskAtStartup', 'update']), 'the page API');
    await openCardMenu(page, 'Personal');
    const rows = await page.evaluate(() => Array.from(document.querySelectorAll('.menu[role="menu"] .menu-item')).map((row) => [row.textContent, row.getAttribute('aria-disabled'), row.title]));
    assertEqual(JSON.stringify(rows), JSON.stringify([['Edit…', null, ''], ['Clone…', null, ''], ['Copy launch option', null, ''], ['Delete…', 'true', 'You need at least one profile']]), 'card menu rows');
    await menuRow(page, 'Delete…').click({ force: true });
    await sleep(200);
    assertEqual(await dialogTitle(page), null, 'the disabled row opens nothing');
    await page.keyboard.press('Escape');
    await waitFor(() => page.evaluate(() => !document.querySelector('.menu[role="menu"]')), 'the card menu to close');
    assertEqual(await page.evaluate(() => document.activeElement.getAttribute('aria-label')), 'Options for Personal', 'focus returns to the options button');
    assertEqual(JSON.stringify(await page.evaluate(() => window.nimbusPage.profiles.remove('default'))), JSON.stringify({ ok: false, error: 'last' }), 'main refuses to delete the last profile');
    assertEqual(registry().profiles.length, 1, 'nothing was deleted');
    // copy launch option
    await openCardMenu(page, 'Personal');
    await menuRow(page, 'Copy launch option').click();
    await waitToast(page, 'Launch option copied');
    assertEqual(await app.evaluate(({ clipboard }) => clipboard.readText()), '--profile=default', 'the launch option is on the clipboard');
  });

  /* ====================================================================
   * Add a profile through the real UI
   * ================================================================== */
  let work = null;
  await step('profiles: "Add profile…" validates the name and opens a window of the new profile in its colour', async () => {
    await ui.locator('#profile-chip').click();
    await waitFor(() => d.popoverOpen('profile-menu'), 'the profile menu');
    await ui.locator('.menu-row', { hasText: 'Add profile…' }).click();
    const page = await d.waitForActive(/^nimbus:\/\/profiles\//);
    await waitFor(async () => (await dialogTitle(page)) === 'Add profile', 'the Add profile dialog');
    assertEqual(await page.evaluate(() => location.hash), '', 'the #new hash is cleared once the dialog opens');
    const dialog = page.locator('dialog[open]');
    const name = dialog.locator('input[name="name"]');
    const fresh = await page.evaluate(() => {
      const node = document.querySelector('dialog[open]');
      const input = node.querySelector('input[name="name"]');
      const groups = Array.from(node.querySelectorAll('[role="radiogroup"]'));
      return {
        maxLength: input.maxLength,
        placeholder: input.placeholder,
        value: input.value,
        focused: document.activeElement === input,
        groups: groups.map((g) => document.getElementById(g.getAttribute('aria-labelledby')).textContent + ':' + g.querySelectorAll('input[type="radio"]').length),
        accent: (node.querySelector('.swatches input:checked') || {}).value,
        glyph: (node.querySelector('.glyphs input:checked') || {}).value,
        glyphNames: Array.from(node.querySelectorAll('.glyphs input')).map((i) => i.getAttribute('aria-label')),
        firstLetter: node.querySelector('.glyphs .glyph-chip').textContent,
        buttons: Array.from(node.querySelectorAll('.dialog-footer .btn')).map((b) => b.textContent)
      };
    });
    assertEqual(fresh.maxLength, 32, 'the name field takes at most 32 characters');
    assertEqual(fresh.placeholder, 'Work, Personal, School', 'placeholder');
    assertEqual(fresh.value + '/' + fresh.focused, '/true', 'the name starts empty and focused');
    assertEqual(JSON.stringify(fresh.groups), JSON.stringify(['Colour:6', 'Icon:12']), 'colour and icon radio groups');
    assertEqual(fresh.accent, ACCENTS.find((accent) => accent !== personalAccent), 'default colour: the first accent no profile uses');
    assertEqual(fresh.glyph, 'initial', 'default icon');
    assertEqual(JSON.stringify(fresh.glyphNames), JSON.stringify(['First letter', 'Person', 'Home', 'Work', 'Heart', 'Star', 'Globe', 'Code', 'Moon', 'Sun', 'Bell', 'Shield']), 'icon names');
    assertEqual(fresh.firstLetter, 'A', 'the first-letter option shows "A" while the name is empty');
    assertEqual(JSON.stringify(fresh.buttons), JSON.stringify(['Cancel', 'Add profile']), 'dialog buttons');

    // empty
    await dialog.locator('.btn-primary').click();
    await waitFor(() => page.evaluate(() => { const e = document.querySelector('dialog[open] .field-error:not([hidden])'); return e && e.textContent === 'Enter a name.'; }), 'the "Enter a name." error');
    assertEqual(await name.getAttribute('aria-invalid'), 'true', 'the field is marked invalid');
    // 33 characters cannot be entered
    await name.click();
    await page.keyboard.type('x'.repeat(40));
    assertEqual((await name.inputValue()).length, 32, 'typing stops at 32 characters');
    // duplicate, different case
    await name.fill('');
    await page.keyboard.type('PERSONAL');
    assertEqual(await page.evaluate(() => document.querySelector('dialog[open] .glyphs .glyph-chip').textContent), 'P', 'the first-letter option follows the name');
    await dialog.locator('.btn-primary').click();
    await waitFor(() => page.evaluate(() => { const e = document.querySelector('dialog[open] .field-error:not([hidden])'); return e && e.textContent === 'You already have a profile with that name.'; }), 'the duplicate-name error');
    assertEqual(registry().profiles.length, 1, 'no profile was created by the rejected attempts');
    assertEqual(JSON.stringify(await page.evaluate(() => window.nimbusPage.profiles.create({ name: ' personal ', accent: 'sky', glyph: 'home' }))), JSON.stringify({ ok: false, error: 'name-taken' }), 'main rejects the duplicate too');
    assertEqual((await page.evaluate(() => window.nimbusPage.profiles.create({ name: 'x'.repeat(33), accent: 'sky', glyph: 'home' }))).error, 'invalid', 'main rejects a 33-character name');
    assertEqual((await page.evaluate(() => window.nimbusPage.profiles.create({ name: 'Fine', accent: 'pink', glyph: 'home' }))).error, 'invalid', 'main rejects an unknown colour');
    assertEqual((await page.evaluate(() => window.nimbusPage.profiles.create({ name: 'Fine', accent: 'sky', glyph: '../x' }))).error, 'invalid', 'main rejects an unknown icon');
    assertEqual(registry().profiles.length, 1, 'still one profile');

    // valid
    await name.fill('');
    await page.keyboard.type('Work');
    await dialog.locator('.swatch[data-accent="sky"]').click();
    await dialog.locator('.glyph-option[title="Work"]').click();
    const preview = await page.evaluate(() => {
      const a = document.querySelector('dialog[open] .profile-preview .profile-avatar');
      return [a.getAttribute('data-size'), a.getAttribute('data-accent'), a.getAttribute('data-glyph'), !!a.querySelector('svg')];
    });
    assertEqual(JSON.stringify(preview), JSON.stringify(['lg', 'sky', 'briefcase', true]), 'the live preview follows the choices');
    const windowsBefore = await windowCount();
    await dialog.locator('.btn-primary').click();
    work = await d.windowOf('Work');
    await noDialog(page);
    await waitToast(page, '“Work” added');
    assertEqual(await windowCount(), windowsBefore + 1, 'one new window');

    const reg = registry();
    const entry = reg.profiles[1];
    ids.work = entry.id;
    assert(/^p[0-9a-f]{8}$/.test(entry.id), 'the new id has the form p + 8 hex', entry.id);
    assertEqual(JSON.stringify([entry.name, entry.accent, entry.glyph]), JSON.stringify(['Work', 'sky', 'briefcase']), 'registry entry');
    assertEqual(readJson(path.join(userDataDir, 'profiles', entry.id, 'settings.json')).accent, 'sky', 'profiles/<id>/settings.json carries the chosen accent');
    const chip = await chipState(work);
    assertEqual(chip.accent, 'sky', 'the new window is tinted by its profile colour');
    assertEqual(chip.labelShown && chip.labelText, 'Work', 'its chip shows the name');
    assertEqual(chip.avatarIcon + '/' + chip.avatarAccent, 'briefcase/sky', 'its avatar shows the icon and colour');
    assert(/ – Work – Nimbus$/.test(chip.windowTitle), 'its window title names the profile', chip.windowTitle);
    assertEqual(await work.evaluate(() => window.nimbus.bootstrap.partition), 'persist:nimbus-' + entry.id, 'its partition');
    assertEqual(JSON.stringify((await d.tabs(work)).map((t) => t.url)), JSON.stringify(['nimbus://newtab/']), 'it opens with one new tab');
    // the first window follows live
    await waitFor(async () => (await chipState(ui)).labelShown, 'the first window to show its label now that there are two profiles');
    const first = await chipState(ui);
    assertEqual(first.labelText, 'Personal', 'label of the first window');
    assert(/ – Personal – Nimbus$/.test(first.windowTitle), 'the first window\'s title now names its profile', first.windowTitle);
    assertEqual(first.accent, personalAccent, 'the first window keeps its own colour');
    // the page follows live
    await waitFor(async () => JSON.stringify(await cardNames(page)) === JSON.stringify(['Personal', 'Work']), 'both cards');
    const startup = await page.evaluate(() => [document.getElementById('ask-switch').disabled, document.getElementById('ask-desc').textContent, document.querySelectorAll('.profile-badge:not([hidden])').length]);
    assertEqual(JSON.stringify(startup), JSON.stringify([false, 'Shows your profiles before any window opens.', 1]), 'the start-up switch is available with two profiles');
    await waitFor(async () => (await card(page, 'Work').locator('.profile-status').textContent()) === 'Open in 1 window', 'the Work card to count its window');
    assertEqual(await card(page, 'Work').locator('.profile-card-footer .btn').textContent(), 'Open window', 'footer button of another profile');
  });

  await step('profiles: the chip label shows only with two profiles, a window of 900 px or more and no tab overflow', async () => {
    await setWidth(ui, 1280);
    let chip = await chipState(ui);
    assertEqual(chip.labelShown && chip.labelText, 'Personal', 'label at 1280 px');
    assert(chip.width > 40, 'the chip is wider than the avatar-only form', chip.width);
    await setWidth(ui, 800);
    chip = await chipState(ui);
    assertEqual(chip.labelShown, false, 'the label is hidden at 800 px');
    assertEqual(chip.width, 30, 'avatar-only chip is --tab-h wide');
    assert(/Personal/.test(chip.title) && /Personal/.test(chip.aria) && /Personal/.test(chip.windowTitle), 'the name stays in the tooltip, the accessible name and the window title', chip);
    await setWidth(ui, 1280);
    await waitFor(async () => (await chipState(ui)).labelShown, 'the label to return at 1280 px');
    // overflowing tabs
    const before = await d.tabs();
    await ui.evaluate((count) => { for (let i = 0; i < count; i += 1) window.NB.tabs.create({ url: 'about:blank', activate: false }); }, 26 - before.length);
    await waitFor(() => ui.evaluate(() => document.getElementById('tabstrip').getAttribute('data-overflow') === 'true'), 'the tab strip to overflow');
    await waitFor(async () => !(await chipState(ui)).labelShown, 'the label to hide while tabs overflow');
    await sleep(600);
    assertEqual(await ui.evaluate(() => document.getElementById('tabstrip').getAttribute('data-overflow')), 'true', 'hiding the label does not flip the overflow state back and forth');
    assertEqual((await chipState(ui)).labelShown, false, 'the label stays hidden while tabs overflow');
    const keep = new Set(before.map((t) => t.id));
    await ui.evaluate((kept) => { window.NB.tabs.list.slice().forEach((t) => { if (kept.indexOf(t.id) === -1) window.NB.tabs.close(t.id, { focus: false }); }); }, Array.from(keep));
    await waitFor(async () => (await d.tabs()).length === before.length, 'the extra tabs to close');
    await waitFor(async () => (await chipState(ui)).labelShown, 'the label to return once the tabs fit again');
    assertEqual(await ui.evaluate(() => document.getElementById('tabstrip').getAttribute('data-overflow')), null, 'no overflow with the label back');
  });

  /* ====================================================================
   * Isolation
   * ================================================================== */
  await step('profiles: two windows of different profiles share nothing (cookies, site storage, bookmarks, history, settings, downloads, permissions, session)', async () => {
    // site data
    await signIn('work-user', work);
    assertEqual(JSON.stringify(await account(ui)), JSON.stringify({ cookie: 'none', ls: 'none', idb: 'none' }), 'Personal sees nothing of the sign-in made in Work');
    await signIn('personal-user', ui);
    assertEqual(JSON.stringify(await account(work)), JSON.stringify({ cookie: 'work-user', ls: 'work-user', idb: 'work-user' }), 'Work keeps its own cookie, localStorage and IndexedDB');
    assertEqual(JSON.stringify(await account(ui)), JSON.stringify({ cookie: 'personal-user', ls: 'personal-user', idb: 'personal-user' }), 'Personal has its own');
    const lastRequests = server.requests.filter((request) => request.path === '/account').slice(-2).map((request) => request.cookie);
    assertEqual(JSON.stringify(lastRequests), JSON.stringify(['nimbus_user=work-user', 'nimbus_user=personal-user']), 'the cookies the server really received');

    // bookmarks
    const personalBookmarks = await bookmarkTitles(ui);
    assert(personalBookmarks.length >= 2, 'Personal has the bookmarks made earlier in the run', personalBookmarks);
    assertEqual(JSON.stringify(await bookmarkTitles(work)), '[]', 'Work starts without bookmarks');
    await work.evaluate((url) => window.nimbus.bookmarks.add({ url, title: 'Work Only', parentId: 'bar' }), base + '/site/field-notes');
    await waitFor(() => work.evaluate(() => Array.from(document.querySelectorAll('#bookmarks-bar .bm-chip-title')).some((n) => n.textContent === 'Work Only')), 'the bookmark in Work\'s bookmarks bar');
    await sleep(300);
    assertEqual(JSON.stringify(await bookmarkTitles(ui)), JSON.stringify(personalBookmarks), 'Personal\'s bookmarks are unchanged');
    assert(!(await ui.evaluate(() => Array.from(document.querySelectorAll('#bookmarks-bar .bm-chip-title')).some((n) => n.textContent === 'Work Only'))), 'Personal\'s bookmarks bar did not get the change event');
    // no channel takes a profile id: extra arguments select nothing
    assertEqual(JSON.stringify((await ui.evaluate((id) => window.nimbus.bookmarks.list(id, { profileId: id }), ids.work)).filter((n) => n.type === 'bookmark').map((n) => n.title)), JSON.stringify(personalBookmarks), 'passing another profile\'s id to bookmarks.list changes nothing');

    // history
    const workHistory = await historyUrls(work);
    const personalHistory = await historyUrls(ui);
    assert(workHistory.indexOf(base + '/sign-in?as=work-user') !== -1, 'Work recorded its visit', workHistory);
    assert(personalHistory.indexOf(base + '/sign-in?as=work-user') === -1, 'Work\'s visit is not in Personal\'s history');
    assert(personalHistory.indexOf(base + '/sign-in?as=personal-user') !== -1 && workHistory.indexOf(base + '/sign-in?as=personal-user') === -1, 'Personal\'s visit is only in Personal\'s history');
    await waitFor(() => /work-user/.test(fs.readFileSync(path.join(userDataDir, 'profiles', ids.work, 'history.json'), 'utf8')), 'Work\'s history file');
    assert(!/work-user/.test(fs.readFileSync(path.join(userDataDir, 'profiles', 'default', 'history.json'), 'utf8')), 'Personal\'s history file does not contain Work\'s visit');

    // settings
    const personalSettings = await ui.evaluate(() => window.nimbus.settings.get());
    await work.evaluate(() => window.nimbus.settings.set({ density: 'compact', showBookmarksBar: true, searchSuggestions: false }));
    await waitFor(() => work.evaluate(() => document.documentElement.getAttribute('data-density') === 'compact'), 'Work to become compact');
    await sleep(300);
    assertEqual(await ui.evaluate(() => document.documentElement.getAttribute('data-density')), personalSettings.density, 'Personal\'s window did not change density');
    assertEqual(JSON.stringify(await ui.evaluate(() => window.nimbus.settings.get())), JSON.stringify(personalSettings), 'Personal\'s settings are untouched');
    assertEqual((await chipState(work)).avatarSize[0], 20, 'compact density: Work\'s chip avatar is 20 px');
    await work.evaluate(() => window.nimbus.settings.set({ density: 'comfortable' }));

    // downloads
    const personalDownloads = await ui.evaluate(() => window.nimbus.downloads.list());
    assert(personalDownloads.length >= 2, 'Personal has the downloads made earlier in the run', personalDownloads.length);
    assertEqual((await work.evaluate(() => window.nimbus.downloads.list())).length, 0, 'Work\'s download list is empty');
    assertEqual(JSON.stringify(await work.evaluate((id) => window.nimbus.downloads.remove(id), personalDownloads[0].id)), 'false', 'Work cannot remove a download of Personal');
    assertEqual((await ui.evaluate(() => window.nimbus.downloads.list())).length, personalDownloads.length, 'Personal\'s list is intact');

    // permissions: Personal remembered "allow notifications" for the test site earlier; Work never did
    assert(/notifications/.test(fs.readFileSync(path.join(userDataDir, 'profiles', 'default', 'permissions.json'), 'utf8')), 'Personal has a remembered decision on disk');
    const personalGuest = await d.go(base + '/permission', ui);
    await personalGuest.locator('#ask').click();
    await waitFor(async () => (await personalGuest.evaluate(() => document.getElementById('result').textContent)) === 'granted', 'Personal to answer from its remembered decision');
    assertEqual(await ui.evaluate(() => !!document.querySelector('.perm-bubble')), false, 'no prompt in Personal');
    const workGuest = await d.go(base + '/permission', work);
    await workGuest.locator('#ask').click();
    await waitFor(() => work.evaluate(() => !!document.querySelector('.perm-bubble')), 'Work to ask, because it remembers nothing');
    await work.locator('.perm-bubble input[type="checkbox"]').uncheck();
    await work.locator('.perm-bubble .btn-secondary').click();
    await waitFor(async () => (await workGuest.evaluate(() => document.getElementById('result').textContent)) === 'denied', 'Work\'s page to be told "denied"');
    assert(!onDisk('profiles', ids.work, 'permissions.json') || !/notifications/.test(fs.readFileSync(path.join(userDataDir, 'profiles', ids.work, 'permissions.json'), 'utf8')), 'Work has no remembered decision');

    // session
    await waitFor(() => {
      try {
        return /\/permission/.test(fs.readFileSync(path.join(userDataDir, 'profiles', ids.work, 'session.json'), 'utf8'));
      } catch (err) {
        return false;
      }
    }, 'Work\'s own session.json', { timeout: 8000 });
    const workSession = readJson(path.join(userDataDir, 'profiles', ids.work, 'session.json'));
    assertEqual(workSession.tabs.length, 1, 'Work\'s session holds Work\'s single tab');
    const personalSession = await waitFor(() => {
      const state = readJson(path.join(userDataDir, 'profiles', 'default', 'session.json'));
      return state.tabs.some((tab) => tab.url === base + '/permission') ? state : null;
    }, 'Personal\'s session.json to hold its current tabs', { timeout: 8000 });
    assert(personalSession.tabs.length > 1, 'Personal\'s session still holds Personal\'s tabs', personalSession.tabs.length);

    // every webview of a window uses the window's partition; a wrong attribute is overwritten by main
    const partitions = await work.evaluate(() => Array.from(document.querySelectorAll('webview')).map((w) => w.getAttribute('partition')));
    assert(partitions.length > 0 && partitions.every((value) => value === 'persist:nimbus-' + ids.work), 'Work\'s tabs use Work\'s partition', partitions);
    const rogue = await work.evaluate((url) => new Promise((resolve, reject) => {
      const view = document.createElement('webview');
      view.setAttribute('partition', 'persist:nimbus');
      view.setAttribute('src', url);
      view.style.cssText = 'position:fixed;left:0;top:0;width:10px;height:10px';
      view.addEventListener('dom-ready', () => resolve(view.getWebContentsId()), { once: true });
      view.addEventListener('did-fail-load', () => reject(new Error('the probe webview failed to load')), { once: true });
      view.id = 'rogue-webview';
      document.body.appendChild(view);
    }), base + '/second');
    const rogueSession = await app.evaluate(({ webContents, session: electronSession }, input) => {
      const contents = webContents.fromId(input.id);
      return { mine: contents.session === electronSession.fromPartition('persist:nimbus-' + input.work), defaults: contents.session === electronSession.fromPartition('persist:nimbus') };
    }, { id: rogue, work: ids.work });
    assertEqual(JSON.stringify(rogueSession), JSON.stringify({ mine: true, defaults: false }), 'a webview asking for another profile\'s partition is forced into its window\'s partition');
    await work.evaluate(() => document.getElementById('rogue-webview').remove());
  });

  await step('profiles: a private window belongs to the profile it was opened from', async () => {
    const historyBefore = await historyUrls(work);
    await work.locator('#btn-menu').click();
    await waitFor(() => d.popoverOpen('app-menu', work), 'the app menu in the Work window');
    await work.locator('.menu-row', { hasText: 'New private window' }).click();
    const priv = await d.windowOf('Work', { isPrivate: true });
    const chip = await chipState(priv);
    assertEqual(chip.visible, true, 'the private window shows the profile chip');
    assertEqual(chip.aria, 'Profile: Work, private window. Switch or manage profiles', 'the chip says it is a private window of Work');
    assertEqual(chip.avatarAccent + '/' + chip.avatarIcon, 'sky/briefcase', 'the avatar still shows the owner profile');
    assert(/ – Work \(Private\) – Nimbus$/.test(chip.windowTitle), 'window title', chip.windowTitle);
    const badge = await priv.evaluate(() => { const b = document.getElementById('private-badge'); return [b.hidden, b.textContent.trim(), b.previousElementSibling.id]; });
    assertEqual(JSON.stringify(badge), JSON.stringify([false, 'Private', 'profile-chip']), 'the Private badge follows the chip');
    assert(/^nimbus-private-\d+$/.test(await priv.evaluate(() => window.nimbus.bootstrap.partition)), 'it has its own in-memory partition');
    assertEqual(JSON.stringify(await bookmarkTitles(priv)), JSON.stringify(['Work Only']), 'it lists Work\'s bookmarks');
    assertEqual((await priv.evaluate(() => window.nimbus.bootstrap.profile)).id, ids.work, 'bootstrap.profile is Work');
    // the profile menu header says so
    await priv.locator('#profile-chip').click();
    await waitFor(() => d.popoverOpen('profile-menu', priv), 'the profile menu in the private window');
    assertEqual(await priv.evaluate(() => document.querySelector('.menu-profile-caption').textContent), 'Private window', 'menu header caption in a private window');
    await d.key('Escape', priv);
    // browsing there is not recorded and shares no cookies
    const seen = await account(priv);
    assertEqual(seen.cookie, 'none', 'the private window does not carry Work\'s cookies');
    await signIn('private-user', priv);
    await sleep(700);
    assertEqual(JSON.stringify(await historyUrls(work)), JSON.stringify(historyBefore), 'nothing was added to Work\'s history');
    assert(!(await historyUrls(ui)).some((url) => /private-user/.test(url)), 'nor to Personal\'s');
    // counted on the Profiles page of the other window (normal and private together)
    const page = await profilesPage(ui);
    await waitFor(async () => (await card(page, 'Work').locator('.profile-status').textContent()) === 'Open in 2 windows', 'the Work card to count both windows');
    const win = await app.browserWindow(priv);
    await win.evaluate((browserWindow) => browserWindow.close());
    await waitFor(async () => (await card(page, 'Work').locator('.profile-status').textContent()) === 'Open in 1 window', 'the count to drop when the private window closes');
    assertEqual((await account(work)).cookie, 'work-user', 'Work is still signed in as before');
  });

  await step('profiles: the profile menu switches to an open window, or opens one', async () => {
    const before = await windowCount();
    await work.locator('#profile-chip').click();
    await waitFor(() => d.popoverOpen('profile-menu', work), 'the profile menu in Work');
    const rows = await work.evaluate(() => Array.from(document.querySelectorAll('.menu-profiles .menu-row')).map((row) => ({
      label: row.querySelector('.menu-label').textContent,
      hint: (row.querySelector('.menu-hint') || { textContent: '' }).textContent,
      avatar: (row.querySelector('.profile-avatar') || { getAttribute: () => null }).getAttribute('data-size')
    })));
    assertEqual(JSON.stringify(rows), JSON.stringify([
      { label: 'Personal', hint: '1 window', avatar: 'sm' },
      { label: 'Add profile…', hint: '', avatar: null },
      { label: 'Manage profiles', hint: '', avatar: null }
    ]), 'menu rows in Work');
    await work.locator('.menu-profiles .menu-row', { hasText: 'Personal' }).click();
    await waitFor(() => app.evaluate(({ BrowserWindow }) => { const w = BrowserWindow.getFocusedWindow(); return !!w && / – Personal – Nimbus$/.test(w.getTitle()); }), 'the Personal window to be focused');
    assertEqual(await windowCount(), before, 'no second Personal window was created');
    assertEqual(registry().lastUsedId, 'default', 'lastUsedId follows the focused normal window');

    // with no window open, one is created
    const workWin = await app.browserWindow(work);
    await workWin.evaluate((browserWindow) => browserWindow.close());
    await waitFor(async () => (await windowCount()) === before - 1, 'the Work window to close');
    await ui.locator('#profile-chip').click();
    await waitFor(() => d.popoverOpen('profile-menu'), 'the profile menu in Personal');
    assertEqual(await ui.evaluate(() => (document.querySelector('.menu-profiles .menu-row .menu-hint') || { textContent: '' }).textContent), '', 'no window count for a profile that is not open');
    await ui.locator('.menu-profiles .menu-row', { hasText: 'Work' }).click();
    work = await d.windowOf('Work');
    assertEqual(await windowCount(), before, 'a Work window was created');
    assertEqual((await chipState(work)).accent, 'sky', 'in its colour');
    assertEqual((await account(work)).cookie, 'work-user', 'and still signed in');
    await waitFor(() => registry().lastUsedId === ids.work, 'lastUsedId to follow');
  });

  /* ====================================================================
   * Edit
   * ================================================================== */
  await step('profiles: editing name, colour and icon updates open windows live; the accent setting and the profile colour are one value', async () => {
    await work.evaluate(() => { window.__notReloaded = true; });
    const page = await profilesPage(ui);
    await openCardMenu(page, 'Work');
    await menuRow(page, 'Edit…').click();
    await waitFor(async () => (await dialogTitle(page)) === 'Edit profile', 'the Edit profile dialog');
    const dialog = page.locator('dialog[open]');
    const prefilled = await page.evaluate(() => { const n = document.querySelector('dialog[open]'); return [n.querySelector('input[name="name"]').value, n.querySelector('.swatches input:checked').value, n.querySelector('.glyphs input:checked').value, Array.from(n.querySelectorAll('.dialog-footer .btn')).map((b) => b.textContent)]; });
    assertEqual(JSON.stringify(prefilled), JSON.stringify(['Work', 'sky', 'briefcase', ['Cancel', 'Save']]), 'the dialog is prefilled');
    // its own name is not a duplicate; another profile's is
    await dialog.locator('input[name="name"]').fill('personal');
    await dialog.locator('.btn-primary').click();
    await waitFor(() => page.evaluate(() => { const e = document.querySelector('dialog[open] .field-error:not([hidden])'); return e && e.textContent === 'You already have a profile with that name.'; }), 'the duplicate-name error when editing');
    await dialog.locator('input[name="name"]').fill('Studio');
    await dialog.locator('.swatch[data-accent="moss"]').click();
    await dialog.locator('.glyph-option[title="Star"]').click();
    await dialog.locator('.btn-primary').click();
    await noDialog(page);
    await waitToast(page, 'Profile updated');
    await waitFor(async () => (await chipState(work)).labelText === 'Studio', 'the open window\'s chip to be renamed');
    const chip = await chipState(work);
    assertEqual(chip.accent, 'moss', 'the open window is re-tinted');
    assertEqual(chip.avatarIcon + '/' + chip.avatarAccent, 'star/moss', 'its avatar follows');
    assertEqual(chip.aria, 'Profile: Studio. Switch or manage profiles', 'its accessible name follows');
    assert(/ – Studio – Nimbus$/.test(chip.windowTitle), 'its window title follows', chip.windowTitle);
    assertEqual(await work.evaluate(() => window.__notReloaded === true), true, 'without reloading the browser UI');
    assertEqual(JSON.stringify(registry().profiles.map((p) => [p.id, p.name, p.accent, p.glyph])[1]), JSON.stringify([ids.work, 'Studio', 'moss', 'star']), 'the registry holds the changes');
    assertEqual((await work.evaluate(() => window.nimbus.settings.get())).accent, 'moss', 'the profile\'s accent setting was changed with it');
    assertEqual((await chipState(ui)).accent, personalAccent, 'the other profile keeps its colour');
    await waitFor(async () => JSON.stringify(await cardNames(page)) === JSON.stringify(['Personal', 'Studio']), 'the card to be renamed in place');
    // the other door: Settings → Accent colour
    await work.evaluate(() => window.nimbus.settings.set({ accent: 'dawn' }));
    await waitFor(() => registry().profiles[1].accent === 'dawn', 'the registry to follow the accent setting');
    await waitFor(async () => (await card(page, 'Studio').locator('.profile-avatar').getAttribute('data-accent')) === 'dawn', 'the card avatar to follow');
    await waitFor(async () => (await chipState(work)).avatarAccent === 'dawn', 'the chip avatar to follow');
    // unknown keys are ignored, bad values refused, unknown ids reported
    assertEqual((await page.evaluate((id) => window.nimbusPage.profiles.update(id, { glyph: 'nope' }), ids.work)).error, 'invalid', 'update rejects an unknown icon');
    assertEqual((await page.evaluate(() => window.nimbusPage.profiles.update('p00000000', { name: 'X' }))).error, 'not-found', 'update reports unknown ids');
    assertEqual((await page.evaluate((id) => window.nimbusPage.profiles.update(id, { id: 'default', createdAt: 5 }), ids.work)).ok, true, 'unknown keys are ignored');
    assertEqual(registry().profiles[1].id, ids.work, 'the id cannot be changed');
  });

  /* ====================================================================
   * Security
   * ================================================================== */
  await step('profiles: management channels answer only nimbus://profiles/; other pages do not even get the API', async () => {
    await ui.evaluate(() => window.NB.commands.run('open-settings'));
    const settingsPage = await d.waitForActive('nimbus://settings/');
    assertEqual(await settingsPage.evaluate(() => typeof window.nimbusPage.profiles), 'undefined', 'nimbus://settings/ has no nimbusPage.profiles');
    assertEqual(await settingsPage.evaluate(() => document.getElementById('private-banner').textContent.trim()), 'Changes here apply to every window of this profile.', 'settings banner copy');
    const settingsId = await guestContentsId(ui);
    const chromeId = await contentsIdOf(ui);
    const before = fs.readFileSync(path.join(userDataDir, 'profiles.json'), 'utf8');
    const evil = [{ name: 'Evil', accent: 'rain', glyph: 'initial' }];
    const problemsBefore = problems.length;
    for (const [label, senderId] of [['nimbus://settings/', settingsId], ['the browser UI', chromeId]]) {
      for (const [channel, args] of [['profiles:create', evil], ['profiles:update', [ids.work, { name: 'Evil' }]], ['profiles:remove', [ids.work]], ['profiles:setAskAtStartup', [true]], ['profiles:clone', [ids.work, { name: 'Evil', accent: 'rain' }]], ['profiles:cancelClone', ['x']]]) {
        const outcome = await invokeAs(senderId, 'nimbus:' + channel, args);
        assert(outcome.rejected && /may not use/.test(outcome.rejected), channel + ' from ' + label + ' is rejected', outcome);
      }
    }
    assert((await invokeAs(settingsId, 'nimbus:profiles:list', [])).rejected, 'profiles:list from nimbus://settings/ is rejected too');
    assertEqual(fs.readFileSync(path.join(userDataDir, 'profiles.json'), 'utf8'), before, 'the registry is untouched');
    // the same technique does reach the handler for an allowed sender, so the rejections above mean something
    const allowedChrome = await invokeAs(chromeId, 'nimbus:profiles:list', []);
    assertEqual(allowedChrome.value && allowedChrome.value.currentId, 'default', 'profiles:list from the browser UI answers, with the sender\'s profile as currentId');
    await profilesPage(ui);
    const profilesId = await guestContentsId(ui);
    const allowedPage = await invokeAs(profilesId, 'nimbus:profiles:setAskAtStartup', [false]);
    assertEqual(JSON.stringify(allowedPage.value), JSON.stringify({ ok: true, askAtStartup: false }), 'the Profiles page may use the management channels');
    // currentId always comes from the sender's window
    const fromWork = await invokeAs(await contentsIdOf(work), 'nimbus:profiles:list', []);
    assertEqual(fromWork.value.currentId, ids.work, 'the Work window is told it is Work');
    assertEqual(JSON.stringify(fromWork.value.profiles.map((p) => [p.name, p.isCurrent])), JSON.stringify([['Personal', false], ['Studio', true]]), 'isCurrent is computed per receiver');
    assertEqual(problems.length, problemsBefore, 'calling the handlers directly logs nothing');
  });

  /* ====================================================================
   * Delete
   * ================================================================== */
  await step('profiles: deleting a profile closes its windows and removes its data; busy downloads and the delete dialog are honoured', async () => {
    const page = await profilesPage(ui);
    const created = await page.evaluate(() => window.nimbusPage.profiles.create({ name: 'Temp', accent: 'ember', glyph: 'bell' }));
    assertEqual(created.ok, true, 'a third profile is created through the page API');
    ids.temp = created.profile.id;
    const temp = await d.windowOf('Temp');
    await signIn('temp-user', temp);
    await waitFor(() => onDisk('Partitions', 'nimbus-' + ids.temp), 'the new profile\'s partition directory');
    // a running download blocks the delete
    await temp.evaluate((dir) => window.nimbus.settings.set({ downloadPath: dir }), env.downloadDir);
    const guest = await d.go(base + '/', temp);
    await guest.locator('#link-slow').click();
    await waitFor(async () => (await temp.evaluate(() => window.nimbus.downloads.list())).some((item) => item.state === 'progressing'), 'a download in progress in Temp');
    assertEqual(JSON.stringify(await page.evaluate((id) => window.nimbusPage.profiles.remove(id), ids.temp)), JSON.stringify({ ok: false, error: 'downloads-active' }), 'a profile with a running download is not deleted');
    assert(onDisk('profiles', ids.temp), 'its data is still there');
    const download = (await temp.evaluate(() => window.nimbus.downloads.list()))[0];
    await temp.evaluate((id) => window.nimbus.downloads.cancel(id), download.id);
    await waitFor(async () => (await temp.evaluate(() => window.nimbus.downloads.list()))[0].state === 'cancelled', 'the download to be cancelled');
    assertEqual((await ui.evaluate(() => window.nimbus.downloads.list())).some((item) => item.id === download.id), false, 'Temp\'s download never showed in Personal\'s list');
    await temp.evaluate(() => { if (window.NB.pop.current) window.NB.pop.close('silent'); });

    await waitFor(async () => (await card(page, 'Temp').locator('.profile-status').textContent()) === 'Open in 1 window', 'the Temp card');
    await openCardMenu(page, 'Temp');
    assertEqual(await menuRow(page, 'Delete…').getAttribute('aria-disabled'), null, 'Delete… is available with several profiles');
    await menuRow(page, 'Delete…').click();
    await waitFor(async () => (await dialogTitle(page)) === 'Delete “Temp”?', 'the delete confirmation');
    const dialog = await page.evaluate(() => {
      const node = document.querySelector('dialog[open]');
      return {
        text: Array.from(node.querySelectorAll('.dialog-message')).map((p) => p.textContent),
        buttons: Array.from(node.querySelectorAll('.dialog-footer .btn')).map((b) => b.textContent + (b.classList.contains('btn-danger') ? '!' : '')),
        focus: document.activeElement.textContent
      };
    });
    assertEqual(JSON.stringify(dialog.text), JSON.stringify([
      'This permanently removes this profile\'s bookmarks, history, saved passwords, extensions, cookies and site data from this computer. Files you downloaded stay where they are. You can\'t undo this.',
      'Its open window will close.'
    ]), 'the confirmation says what is lost and that the window closes');
    assertEqual(JSON.stringify(dialog.buttons), JSON.stringify(['Cancel', 'Delete profile!']), 'buttons');
    assertEqual(dialog.focus, 'Cancel', 'focus starts on Cancel');
    // Cancel changes nothing
    await page.locator('dialog[open] .btn-secondary').click();
    await noDialog(page);
    assertEqual(registry().profiles.length, 3, 'cancelling deletes nothing');
    assertEqual(await page.evaluate(() => document.activeElement.getAttribute('aria-label')), 'Options for Temp', 'focus returns to the options button');
    // now for real
    const windowsBefore = await windowCount();
    await openCardMenu(page, 'Temp');
    await menuRow(page, 'Delete…').click();
    await waitFor(async () => (await dialogTitle(page)) === 'Delete “Temp”?', 'the delete confirmation again');
    await page.locator('dialog[open] .btn-danger').click();
    await waitToast(page, '“Temp” deleted');
    await noDialog(page);
    assertEqual(await windowCount(), windowsBefore - 1, 'the profile\'s window was closed');
    assertEqual(temp.isClosed(), true, 'its browser UI is gone');
    const reg = registry();
    assertEqual(JSON.stringify(reg.profiles.map((p) => p.name)), JSON.stringify(['Personal', 'Studio']), 'the registry no longer lists it');
    assert(!onDisk('profiles', ids.temp), 'profiles/<id> is removed immediately');
    assertEqual(JSON.stringify(reg.pendingDeletes), JSON.stringify(['nimbus-' + ids.temp]), 'its partition is queued for removal at the next start');
    await waitFor(async () => JSON.stringify(await cardNames(page)) === JSON.stringify(['Personal', 'Studio']), 'the card to disappear');
    assertEqual(await windowCount(), 2, 'the other windows stay; no Profiles window was needed');
    assertEqual((await page.evaluate((id) => window.nimbusPage.profiles.remove(id), ids.temp)).error, 'not-found', 'deleting it again reports not-found');
    assertEqual((await page.evaluate((id) => window.nimbusPage.profiles.open(id), ids.temp)).error, 'not-found', 'opening it reports not-found');
  });

  await step('profiles: deleting the profile that hosts the Profiles tab leaves the stand-alone Profiles window', async () => {
    const page = await profilesPage(ui);
    const created = await page.evaluate(() => window.nimbusPage.profiles.create({ name: 'Short Lived', accent: 'storm', glyph: 'moon' }));
    ids.short = created.profile.id;
    const own = await d.windowOf('Short Lived');
    const ownPage = await profilesPage(own);
    assertEqual(await card(ownPage, 'Short Lived').locator('.profile-badge').isVisible(), true, 'the tab knows which profile it belongs to');
    await openCardMenu(ownPage, 'Short Lived');
    await menuRow(ownPage, 'Delete…').click();
    await waitFor(async () => (await dialogTitle(ownPage)) === 'Delete “Short Lived”?', 'the delete confirmation in the profile\'s own window');
    await ownPage.locator('dialog[open] .btn-danger').click();
    const picker = await d.pickerWindow();
    await waitFor(() => own.isClosed(), 'the profile\'s own window to close');
    await waitToast(picker, '“Short Lived” deleted');
    assert((await windowTitles()).indexOf('Nimbus profiles') !== -1, 'a window titled "Nimbus profiles" is open', await windowTitles());
    const view = await picker.evaluate(() => ({
      mode: document.documentElement.getAttribute('data-mode'),
      heading: document.querySelector('h1').textContent,
      headings: document.querySelectorAll('h1').length,
      sidebar: !!document.querySelector('.sidebar'),
      names: Array.from(document.querySelectorAll('.profile-name')).map((n) => n.textContent),
      api: Object.keys(window.nimbusPage).sort()
    }));
    assertEqual(JSON.stringify(view), JSON.stringify({ mode: 'picker', heading: 'Choose a profile', headings: 1, sidebar: false, names: ['Personal', 'Studio'], api: ['bootstrap', 'isPrivate', 'profiles'] }), 'the Profiles window');
    assert(!onDisk('profiles', ids.short), 'the profile directory is gone');
    assertEqual(registry().profiles.length, 2, 'two profiles are left');
    // only the profiles namespace answers the Profiles window
    const pickerId = await contentsIdOf(picker);
    for (const channel of ['settings:get', 'bookmarks:list', 'history:search', 'downloads:list', 'data:clear', 'page:openUrl']) {
      const outcome = await invokeAs(pickerId, 'nimbus:' + channel, [{}]);
      assert(outcome.rejected && /may not use/.test(outcome.rejected), channel + ' from the Profiles window is rejected', outcome);
    }
    // choosing a profile focuses its window and closes the Profiles window
    const windowsBefore = await windowCount();
    await clickClosing(picker, card(picker, 'Personal').locator('.profile-card-footer .btn'));
    await waitFor(() => picker.isClosed(), 'the Profiles window to close after choosing');
    await profilesWindowGone();
    assertEqual(await windowCount(), windowsBefore - 1, 'no extra Personal window was opened');
  });

  /* ====================================================================
   * Cloning
   * ================================================================== */
  const snapshotDirs = () => JSON.stringify({ profiles: listDirs('profiles'), partitions: listDirs('Partitions') });
  let copy = null;

  await step('cloning: the options dialog; cloning Personal with everything closes its window and runs in the Profiles window', async () => {
    // Personal: bookmarks from earlier, signed in as personal-user, history with that visit
    assertEqual(JSON.stringify(await account(ui)), JSON.stringify({ cookie: 'personal-user', ls: 'personal-user', idb: 'personal-user' }), 'Personal is signed in');
    const sourceBookmarks = await bookmarkTitles(ui);
    const sourceBookmarksFile = () => JSON.stringify(readJson(path.join(userDataDir, 'profiles', 'default', 'bookmarks.json')).nodes.map((n) => [n.title, n.url]));
    const sourceBookmarksBefore = sourceBookmarksFile();
    const page = await profilesPage(ui);
    await openCardMenu(page, 'Personal');
    await menuRow(page, 'Clone…').click();
    await waitFor(async () => (await dialogTitle(page)) === 'Clone “Personal”', 'the clone dialog');
    const dialog = await page.evaluate(() => {
      const node = document.querySelector('dialog[open]');
      const input = node.querySelector('input[name="name"]');
      const boxes = Array.from(node.querySelectorAll('input[type="checkbox"]'));
      return {
        name: input.value,
        selected: input.selectionStart === 0 && input.selectionEnd === input.value.length && document.activeElement === input,
        maxLength: input.maxLength,
        accent: node.querySelector('.swatches input:checked').value,
        heading: document.getElementById(node.querySelector('[role="group"][aria-labelledby]').getAttribute('aria-labelledby')).textContent,
        boxes: boxes.map((box) => [box.name, box.checked, box.closest('label').querySelector('.check-text span').textContent, box.getAttribute('aria-describedby') ? document.getElementById(box.getAttribute('aria-describedby')).textContent : '']),
        note: node.querySelector('.dialog-note').textContent,
        buttons: Array.from(node.querySelectorAll('.dialog-footer .btn')).map((b) => b.textContent)
      };
    });
    assertEqual(dialog.name, 'Personal copy', 'the name is prefilled');
    assertEqual(dialog.selected, true, 'and selected');
    assertEqual(dialog.maxLength, 32, 'name length limit');
    const used = registry().profiles.map((p) => p.accent);
    assertEqual(dialog.accent, ACCENTS.find((accent) => used.indexOf(accent) === -1), 'default colour: the first accent no profile uses');
    assertEqual(dialog.heading, 'What to copy', 'group heading');
    assertEqual(JSON.stringify(dialog.boxes), JSON.stringify([
      ['settings', true, 'Settings and shortcuts', 'Theme, search engine, start-up and new tab shortcuts.'],
      ['bookmarks', true, 'Bookmarks', ''],
      ['history', true, 'Browsing history', ''],
      ['siteData', true, 'Cookies and site data', 'Keeps you signed in to sites in the new profile.'],
      ['passwords', true, 'Saved passwords', ''],
      ['extensions', true, 'Extensions', 'Their settings come along. Extensions loaded from a folder keep using that folder.']
    ]), 'the six options, all ticked, with their hints');
    assertEqual(dialog.note, 'Open tabs and the download list aren\'t copied. Some sites may ask you to sign in again.', 'the note');
    assertEqual(JSON.stringify(dialog.buttons), JSON.stringify(['Cancel', 'Clone']), 'buttons');
    await page.locator('dialog[open] .swatch[data-accent="storm"]').click();

    // "Clone" with open windows asks first and closes nothing
    const windowsBefore = await windowCount();
    const dirsBefore = snapshotDirs();
    await page.locator('dialog[open] .btn-primary').click();
    await waitFor(async () => (await dialogTitle(page)) === 'Close Personal\'s windows to clone it?', 'the close-windows confirmation');
    const confirm = await page.evaluate(() => {
      const node = document.querySelector('dialog[open]');
      return [node.querySelector('.dialog-message').textContent, Array.from(node.querySelectorAll('.dialog-footer .btn')).map((b) => b.textContent), document.activeElement.textContent];
    });
    assertEqual(JSON.stringify(confirm), JSON.stringify([
      'Nimbus needs to close the open window of “Personal” so nothing changes while it\'s being copied. You can open it again as soon as the copy is done.',
      ['Cancel', 'Close windows and clone'],
      'Cancel'
    ]), 'the confirmation text, buttons and initial focus');
    assertEqual(await windowCount(), windowsBefore, 'asking closed nothing');
    assertEqual(snapshotDirs(), dirsBefore, 'and created nothing');
    assertEqual(JSON.stringify(await page.evaluate(() => window.nimbusPage.profiles.clone('default', { name: 'Personal copy', accent: 'storm' }))), JSON.stringify({ ok: false, error: 'has-windows', windows: 1 }), 'clone without closeWindows resolves has-windows');
    assertEqual(await windowCount(), windowsBefore, 'still nothing closed');

    // go: the job is slowed down so its progress can be observed
    await patchCopy('slow', 500);
    await page.locator('dialog[open] .btn-primary').click();
    const picker = await d.pickerWindow();
    await waitFor(() => ui.isClosed(), 'the Personal window to close');
    await waitFor(() => picker.evaluate(() => { const detail = document.querySelector('.job-card .job-detail'); return !!detail && / of /.test(detail.textContent); }), 'the job card to report copied bytes', { timeout: 15000 });
    const job = await picker.evaluate(() => {
      const node = document.querySelector('.job-card');
      const bar = node.querySelector('.progress');
      return {
        first: document.getElementById('job') === document.querySelector('.page-content').firstElementChild,
        role: node.getAttribute('role') + '/' + node.getAttribute('aria-label'),
        title: node.querySelector('.job-title-text').textContent,
        detail: node.querySelector('.job-detail').textContent,
        bar: bar.getAttribute('role') + '/' + (bar.getAttribute('data-indeterminate') || 'determinate'),
        now: Number(bar.getAttribute('aria-valuenow')),
        cancel: node.querySelector('.job-cancel').textContent + '/' + node.querySelector('.job-cancel').hidden,
        live: node.getAttribute('aria-live')
      };
    });
    assertEqual(job.first, true, 'the job card is the first thing in the page body');
    assertEqual(job.role, 'group/Clone progress', 'job card role and name');
    assertEqual(job.title, 'Cloning “Personal” to “Personal copy”…', 'job title');
    assert(/^[\d.,]+ (B|KB|MB|GB) of [\d.,]+ (B|KB|MB|GB)$/.test(job.detail), 'progress line', job.detail);
    assertEqual(job.bar, 'progressbar/determinate', 'a determinate progress bar while copying');
    assert(job.now >= 0 && job.now <= 100, 'progress value', job.now);
    assertEqual(job.cancel, 'Cancel/false', 'the job can be cancelled while copying');
    assertEqual(job.live, null, 'progress is not a live region');
    // while the job runs
    assertEqual(JSON.stringify(await picker.evaluate(() => window.nimbusPage.profiles.open('default'))), JSON.stringify({ ok: false, error: 'busy' }), 'the source cannot be opened while it is being cloned');
    assertEqual(JSON.stringify(await picker.evaluate((id) => window.nimbusPage.profiles.clone(id, { name: 'Second job', accent: 'rain' }), ids.work)), JSON.stringify({ ok: false, error: 'busy' }), 'a second clone is refused');
    assertEqual(JSON.stringify(await picker.evaluate(() => window.nimbusPage.profiles.remove('default'))), JSON.stringify({ ok: false, error: 'busy' }), 'the source cannot be deleted');
    assertEqual(await card(picker, 'Personal').locator('.profile-card-footer .btn').isDisabled(), true, 'the source card\'s Open button is disabled');
    await openCardMenu(picker, 'Studio');
    const rows = await picker.evaluate(() => Array.from(document.querySelectorAll('.menu[role="menu"] .menu-item')).map((row) => [row.textContent, row.getAttribute('aria-disabled')]));
    assertEqual(JSON.stringify(rows), JSON.stringify([['Edit…', null], ['Clone…', 'true'], ['Copy launch option', null], ['Delete…', 'true']]), '"Clone…" and "Delete…" are disabled on every card during a job');
    await picker.keyboard.press('Escape');
    assert(listDirs('profiles').some((name) => /^\.clone-p[0-9a-f]{8}$/.test(name)), 'the copy is staged in profiles/.clone-<id>', listDirs('profiles'));
    assertEqual(registry().profiles.length, 2, 'nothing is registered before the job finishes');

    await waitToast(picker, '“Personal copy” is ready', 40000);
    await patchCopy('restore');
    assertEqual(await picker.evaluate(() => !!document.querySelector('.job-card')), false, 'the job card disappears');
    assertEqual(await picker.evaluate(() => document.querySelector('.toast .toast-action').textContent), 'Open', 'the toast offers to open the new profile');
    await waitFor(async () => JSON.stringify(await cardNames(picker)) === JSON.stringify(['Personal', 'Studio', 'Personal copy']), 'the new card');

    const reg = registry();
    const entry = reg.profiles[2];
    ids.copy = entry.id;
    assertEqual(JSON.stringify([entry.name, entry.accent, entry.glyph]), JSON.stringify(['Personal copy', 'storm', 'initial']), 'the registry entry of the clone (source icon, chosen colour)');
    const store = listDirs('profiles', entry.id);
    for (const name of ['bookmarks.json', 'history.json', 'settings.json', 'shortcuts.json', 'permissions.json']) assert(store.indexOf(name) !== -1, name + ' was copied', store);
    for (const name of ['session.json', 'downloads.json']) assert(store.indexOf(name) === -1, name + ' is never copied', store);
    const partition = listDirs('Partitions', 'nimbus-' + entry.id);
    assert(partition.indexOf('Cookies') !== -1, 'the cookie database was copied', partition);
    for (const name of ['Cache', 'Code Cache', 'GPUCache', 'Service Worker', 'Session Storage', 'blob_storage', 'Network Persistent State']) assert(partition.indexOf(name) === -1, name + ' is not copied', partition);
    assert(listDirs('Partitions', 'nimbus').indexOf('Cache') !== -1, 'the source partition does have a cache that was skipped', listDirs('Partitions', 'nimbus'));
    const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [e.name]));
    const copiedNames = walk(path.join(userDataDir, 'Partitions', 'nimbus-' + entry.id));
    assert(copiedNames.every((name) => name !== 'LOCK' && name !== 'LOG' && name !== 'LOG.old' && !/\.tmp$/.test(name)), 'no lock, log or temporary files were copied', copiedNames.filter((n) => /^(LOCK|LOG)/.test(n)));
    const settings = readJson(path.join(userDataDir, 'profiles', entry.id, 'settings.json'));
    assertEqual(settings.accent, 'storm', 'the clone\'s accent is the colour chosen in the dialog, not the source\'s');
    assert(personalAccent !== 'storm', 'the source uses another accent', personalAccent);
    const sourceSettings = readJson(path.join(userDataDir, 'profiles', 'default', 'settings.json'));
    assertEqual(settings.searchEngine + '/' + settings.theme + '/' + settings.startup, sourceSettings.searchEngine + '/' + sourceSettings.theme + '/' + sourceSettings.startup, 'the other settings came along');
    assertEqual(sourceSettings.accent, personalAccent, 'the source\'s accent is unchanged');
    assert(!listDirs('profiles').some((name) => /^\.clone-/.test(name)), 'the staging directory is gone', listDirs('profiles'));
    assertEqual(sourceBookmarksFile(), sourceBookmarksBefore, 'the source\'s bookmarks file is unchanged');

    // open the clone from the toast
    await clickClosing(picker, picker.locator('.toast .toast-action'));
    copy = await d.windowOf('Personal copy');
    await waitFor(() => picker.isClosed(), 'the Profiles window to close after opening the clone');
    assertEqual((await chipState(copy)).accent, 'storm', 'the clone\'s window has its colour');
    assertEqual(JSON.stringify((await d.tabs(copy)).map((t) => t.url)), JSON.stringify(['nimbus://newtab/']), 'open tabs were not carried over: one new tab');
    assertEqual(JSON.stringify(await bookmarkTitles(copy)), JSON.stringify(sourceBookmarks), 'the bookmarks came along');
    assertEqual(JSON.stringify(await account(copy)), JSON.stringify({ cookie: 'personal-user', ls: 'personal-user', idb: 'personal-user' }), 'the clone is still signed in: cookie, localStorage and IndexedDB were copied');
    assert((await historyUrls(copy)).indexOf(base + '/sign-in?as=personal-user') !== -1, 'the history came along');
    assertEqual((await copy.evaluate(() => window.nimbus.downloads.list())).length, 0, 'the download list was not copied');
    // the remembered permission came along with the site data
    const guest = await d.go(base + '/permission', copy);
    await guest.locator('#ask').click();
    await waitFor(async () => (await guest.evaluate(() => document.getElementById('result').textContent)) === 'granted', 'the clone to answer from the copied permission decision');
    assertEqual(sourceBookmarks.length >= 2, true, 'there were bookmarks to copy');
  });

  await step('cloning: the clone and its source are independent afterwards; the source is unlocked and unchanged', async () => {
    await signIn('clone-user', copy);
    await copy.evaluate((url) => window.nimbus.bookmarks.add({ url, title: 'Clone Only', parentId: 'bar' }), base + '/site/night-sky');
    assertEqual((await account(copy)).cookie, 'clone-user', 'the clone changed its own cookie');
    // reopen the source from the clone's profile menu
    await copy.locator('#profile-chip').click();
    await waitFor(() => d.popoverOpen('profile-menu', copy), 'the profile menu in the clone');
    await copy.locator('.menu-profiles .menu-row', { has: copy.locator('.menu-label', { hasText: /^Personal$/ }) }).click();
    ui = await d.windowOf('Personal');
    d = makeDriver(app, ui);
    assertEqual(JSON.stringify(await account(ui)), JSON.stringify({ cookie: 'personal-user', ls: 'personal-user', idb: 'personal-user' }), 'the source still has its own sign-in');
    assert((await bookmarkTitles(ui)).indexOf('Clone Only') === -1, 'the clone\'s new bookmark is not in the source');
    assert((await bookmarkTitles(copy)).indexOf('Clone Only') !== -1, 'it is in the clone');
    assert(!(await historyUrls(ui)).some((url) => /clone-user/.test(url)), 'the clone\'s visit is not in the source\'s history');
    assertEqual((await ui.evaluate(() => window.nimbus.downloads.list())).length >= 2, true, 'the source kept its download list');
  });

  await step('cloning: only "Bookmarks" ticked copies bookmarks and nothing else', async () => {
    const page = await profilesPage(copy);
    await openCardMenu(page, 'Personal');
    await menuRow(page, 'Clone…').click();
    await waitFor(async () => (await dialogTitle(page)) === 'Clone “Personal”', 'the clone dialog');
    assertEqual(await page.locator('dialog[open] input[name="name"]').inputValue(), 'Personal copy 2', '"Personal copy" is taken: the next free name is offered');
    await page.locator('dialog[open] input[name="name"]').fill('Bookmarks only');
    for (const name of ['settings', 'history', 'siteData', 'passwords', 'extensions']) await page.locator('dialog[open] input[name="' + name + '"]').uncheck();
    await page.locator('dialog[open] .swatch[data-accent="ember"]').click();
    await page.locator('dialog[open] .btn-primary').click();
    await waitFor(async () => (await dialogTitle(page)) === 'Close Personal\'s windows to clone it?', 'the close-windows confirmation');
    await page.locator('dialog[open] .btn-primary').click();
    // the calling tab is in another profile: the job shows in this page, no Profiles window is needed
    await waitToast(page, '“Bookmarks only” is ready', 30000);
    await waitFor(() => ui.isClosed(), 'the source\'s window to have closed');
    assert((await windowTitles()).indexOf('Nimbus profiles') === -1, 'no Profiles window was opened', await windowTitles());
    ids.bookmarksOnly = idOf('Bookmarks only');
    assertEqual(JSON.stringify(listDirs('profiles', ids.bookmarksOnly)), JSON.stringify(['bookmarks.json', 'settings.json']), 'only bookmarks (and the new profile\'s settings) exist');
    assert(!onDisk('Partitions', 'nimbus-' + ids.bookmarksOnly), 'no site data was copied');
    const settings = readJson(path.join(userDataDir, 'profiles', ids.bookmarksOnly, 'settings.json'));
    assertEqual(settings.accent + '/' + settings.searchEngine, 'ember/duckduckgo', 'default settings with the chosen colour (the source\'s settings were not copied)');
    await page.locator('.toast .toast-action').click();
    const only = await d.windowOf('Bookmarks only');
    const sourceTitles = readJson(path.join(userDataDir, 'profiles', 'default', 'bookmarks.json')).nodes.filter((n) => n.type === 'bookmark').map((n) => n.title);
    assertEqual(JSON.stringify((await bookmarkTitles(only)).sort()), JSON.stringify(sourceTitles.slice().sort()), 'the bookmarks came along');
    assertEqual((await historyUrls(only)).length, 0, 'no history');
    // the profile has the default search engine, so use the address bar with a full URL
    assertEqual(JSON.stringify(await account(only)), JSON.stringify({ cookie: 'none', ls: 'none', idb: 'none' }), 'the test site sees no cookie and no site data');
    const win = await app.browserWindow(only);
    await win.evaluate((browserWindow) => browserWindow.close());
    await waitFor(() => only.isClosed(), 'the window to close');
  });

  await step('cloning: Cancel while copying, and a copy that fails, leave nothing behind', async () => {
    const page = await profilesPage(copy);
    const registryBefore = fs.readFileSync(path.join(userDataDir, 'profiles.json'), 'utf8');
    const dirsBefore = snapshotDirs();

    // cancel
    await patchCopy('slow', 300);
    const started = await page.evaluate(() => window.nimbusPage.profiles.clone('default', { name: 'Never made', accent: 'sky', closeWindows: true }));
    assertEqual(started.ok, true, 'the job starts');
    await waitFor(() => page.evaluate(() => { const detail = document.querySelector('.job-card .job-detail'); return !!detail && / of /.test(detail.textContent); }), 'the copying phase', { timeout: 15000 });
    assert(listDirs('profiles').some((name) => /^\.clone-/.test(name)), 'files are being staged', listDirs('profiles'));
    await page.locator('.job-card .job-cancel').click();
    await waitToast(page, 'Cloning cancelled. Nothing was created.', 20000);
    await patchCopy('restore');
    assertEqual(await page.evaluate(() => document.getElementById('job').children.length), 0, 'the job card is gone');
    await waitFor(() => snapshotDirs() === dirsBefore, 'the staging directory to be removed');
    assertEqual(fs.readFileSync(path.join(userDataDir, 'profiles.json'), 'utf8'), registryBefore, 'no registry entry was added');
    assertEqual((await page.evaluate(() => window.nimbusPage.profiles.cancelClone('nope'))).error, 'not-found', 'cancelling an unknown job reports not-found');

    // failure
    await patchCopy('fail');
    const failing = await page.evaluate(() => window.nimbusPage.profiles.clone('default', { name: 'Never made either', accent: 'sky', closeWindows: true }));
    assertEqual(failing.ok, true, 'the second job starts');
    await waitFor(() => page.evaluate(() => { const node = document.querySelector('.job-error .job-error-text'); return !!node && node.textContent === 'Something went wrong while copying. Nothing was created.'; }), 'the failure banner', { timeout: 20000 });
    await patchCopy('restore');
    const banner = await page.evaluate(() => { const node = document.querySelector('.job-error'); return [!!node.querySelector('svg'), node.querySelector('.btn').textContent, !!document.querySelector('.job-card')]; });
    assertEqual(JSON.stringify(banner), JSON.stringify([true, 'Dismiss', false]), 'the banner has an icon and a Dismiss button, and replaces the job card');
    await waitFor(() => snapshotDirs() === dirsBefore, 'everything the failed job wrote to be removed');
    assertEqual(fs.readFileSync(path.join(userDataDir, 'profiles.json'), 'utf8'), registryBefore, 'the failed job registered nothing');
    await page.locator('.job-error .btn').click();
    assertEqual(await page.evaluate(() => document.getElementById('job').children.length), 0, 'Dismiss removes the banner');
    // the source is usable again, and a clone works again
    assertEqual(JSON.stringify(await page.evaluate(() => window.nimbusPage.profiles.open('default'))), JSON.stringify({ ok: true }), 'the source can be opened again after the failed job');
    ui = await d.windowOf('Personal');
    d = makeDriver(app, ui);
    assertEqual((await account(ui)).cookie, 'personal-user', 'and is unharmed');
    // validation in main
    assertEqual((await page.evaluate(() => window.nimbusPage.profiles.clone('default', { name: 'Personal copy', accent: 'sky', closeWindows: true }))).error, 'name-taken', 'clone rejects a taken name');
    assertEqual((await page.evaluate(() => window.nimbusPage.profiles.clone('default', { name: 'Ok', accent: 'sky', copy: { history: 'yes' }, closeWindows: true }))).error, 'invalid', 'clone rejects non-boolean options');
    assertEqual((await page.evaluate(() => window.nimbusPage.profiles.clone('p00000000', { name: 'Ok', accent: 'sky' }))).error, 'not-found', 'clone reports an unknown source');
    assertEqual(fs.readFileSync(path.join(userDataDir, 'profiles.json'), 'utf8').replace(/"lastUsedId": "[^"]*"/, ''), registryBefore.replace(/"lastUsedId": "[^"]*"/, ''), 'none of the rejected calls changed the registry');
    assertEqual(await ui.isClosed(), false, 'and none of them closed the source\'s window');
  });

  /* ====================================================================
   * Start-up: ask which profile, --profile, persistence
   * ================================================================== */
  await step('profiles: "ask at startup" is switched on through the page', async () => {
    const page = await profilesPage(ui);
    const sw = page.locator('#ask-switch');
    assertEqual(await sw.getAttribute('aria-checked'), 'false', 'off by default');
    await sw.focus();
    await page.keyboard.press('Space');
    await waitFor(() => registry().askAtStartup === true, 'askAtStartup in the registry');
    assertEqual(await sw.getAttribute('aria-checked'), 'true', 'the switch is on');
    // the other open Profiles page follows
    const other = await profilesPage(copy);
    await waitFor(async () => (await other.locator('#ask-switch').getAttribute('aria-checked')) === 'true', 'the switch in the other window');
  });

  const expected = { names: ['Personal', 'Studio', 'Personal copy', 'Bookmarks only'] };
  await step('profiles: with "ask at startup" the app starts with only the Profiles window; choosing a profile opens it', async () => {
    await session.close();
    const before = registry();
    session = await launch({ userDataDir, problems, expect: 'picker' });
    app = session.app;
    const picker = session.ui;
    d = makeDriver(app, picker);
    assertEqual(JSON.stringify(await windowTitles()), JSON.stringify(['Nimbus profiles']), 'only the Profiles window is open');
    const view = await picker.evaluate(() => ({
      mode: document.documentElement.getAttribute('data-mode'),
      heading: document.querySelector('h1').textContent,
      lead: document.querySelector('.picker-lead').textContent,
      logo: !!document.querySelector('.picker-logo svg'),
      sidebar: !!document.querySelector('.sidebar'),
      names: Array.from(document.querySelectorAll('.profile-name')).map((n) => n.textContent),
      buttons: Array.from(document.querySelectorAll('.profile-card-footer .btn')).map((b) => b.textContent + (b.classList.contains('btn-primary') ? '!' : '')),
      badges: document.querySelectorAll('.profile-badge:not([hidden])').length,
      statuses: Array.from(document.querySelectorAll('.profile-status')).map((n) => n.textContent),
      focus: document.activeElement.getAttribute('aria-label'),
      askOn: document.getElementById('ask-switch').getAttribute('aria-checked'),
      add: document.getElementById('add-profile-picker').textContent.trim(),
      bootstrap: [window.nimbusPage.bootstrap.picker, window.nimbusPage.bootstrap.profile]
    }));
    assertEqual(view.mode + '/' + view.heading, 'picker/Choose a profile', 'picker layout and heading');
    assertEqual(view.lead, 'Each profile keeps its own bookmarks, history, passwords and sign-ins.', 'the line under the heading');
    assertEqual(view.logo + '/' + view.sidebar, 'true/false', 'logo shown, no sidebar');
    assertEqual(JSON.stringify(view.names), JSON.stringify(expected.names), 'every profile survived the restart, in order');
    assertEqual(JSON.stringify(view.buttons), JSON.stringify(['Open!', 'Open!', 'Open!', 'Open!']), 'each card has a primary "Open" button');
    assertEqual(view.badges, 0, 'no "This profile" badge in the Profiles window');
    assertEqual(JSON.stringify(view.statuses), JSON.stringify(['Not open', 'Not open', 'Not open', 'Not open']), 'nothing is open yet');
    const lastUsed = before.profiles.find((p) => p.id === before.lastUsedId).name;
    assertEqual(view.focus, 'Open ' + lastUsed, 'initial focus is on the last used profile\'s Open button');
    assertEqual(view.askOn, 'true', 'the start-up switch shows the setting');
    assertEqual(view.add, 'Add profile', 'an "Add profile" button under the grid');
    assertEqual(JSON.stringify(view.bootstrap), JSON.stringify([true, null]), 'bootstrap for the Profiles window');
    // house-keeping at this start removed the deleted profiles' partitions
    assertEqual(JSON.stringify(registry().pendingDeletes), '[]', 'pendingDeletes is empty after the restart');
    assert(!onDisk('Partitions', 'nimbus-' + ids.temp), 'the deleted profile\'s partition is gone after the restart');
    assert(!onDisk('Partitions', 'nimbus-' + ids.short), 'and the other deleted profile\'s');
    assert(onDisk('Partitions', 'nimbus-' + ids.work) && onDisk('Partitions', 'nimbus-' + ids.copy) && onDisk('Partitions', 'nimbus'), 'the partitions of existing profiles are kept');
    // keyboard: Enter on the focused Open button would open the last used profile; pick Studio with a click instead
    await clickClosing(picker, card(picker, 'Studio').locator('.profile-card-footer .btn'));
    work = await d.windowOf('Studio');
    await waitFor(() => picker.isClosed(), 'the Profiles window to close');
    await profilesWindowGone();
    assertEqual(await windowCount(), 1, 'one window: Studio\'s');
    ui = work;
    d = makeDriver(app, ui);
    const chip = await chipState(work);
    assertEqual(chip.labelText + '/' + chip.accent + '/' + chip.avatarIcon, 'Studio/dawn/star', 'name, colour and icon persisted across the restart');
    assertEqual((await account(work)).cookie, 'work-user', 'Studio is still signed in after the restart');
    assertEqual(JSON.stringify(await bookmarkTitles(work)), JSON.stringify(['Work Only']), 'Studio\'s bookmark persisted');
  });

  await step('profiles: clones and their data persist across the restart; "ask at startup" is switched off again', async () => {
    const page = await profilesPage(ui);
    assertEqual(JSON.stringify(await page.evaluate((id) => window.nimbusPage.profiles.open(id), ids.copy)), JSON.stringify({ ok: true }), 'the clone opens');
    copy = await d.windowOf('Personal copy');
    assertEqual(JSON.stringify(await account(copy)), JSON.stringify({ cookie: 'clone-user', ls: 'clone-user', idb: 'clone-user' }), 'the clone kept the sign-in it made itself');
    assert((await bookmarkTitles(copy)).indexOf('Clone Only') !== -1, 'and its bookmark');
    assertEqual((await chipState(copy)).accent, 'storm', 'and its colour');
    await page.locator('#ask-switch').click();
    await waitFor(() => registry().askAtStartup === false, 'askAtStartup off in the registry');
    const win = await app.browserWindow(copy);
    await win.evaluate((browserWindow) => browserWindow.close());
    await waitFor(() => copy.isClosed(), 'the clone\'s window to close');
  });

  await step('profiles: --profile=<id> opens URLs in that profile; an unknown id falls back to the last used profile silently', async () => {
    await session.close();
    const problemsBefore = problems.length;
    session = await launch({ userDataDir, problems, args: ['--profile=' + ids.copy, base + '/second'] });
    app = session.app;
    ui = session.ui;
    d = makeDriver(app, ui);
    assertEqual(await ui.evaluate(() => window.NB.profile.name), 'Personal copy', 'the window belongs to the profile named on the command line');
    const guest = await d.waitForActive(base + '/second');
    assertEqual(await guest.title(), 'Second Page', 'the URL from the command line is open in it');
    assertEqual(await windowCount(), 1, 'one window');
    assertEqual((await account(ui)).cookie, 'clone-user', 'with that profile\'s cookies');
    await waitFor(() => registry().lastUsedId === ids.copy, 'lastUsedId');
    await session.close();

    session = await launch({ userDataDir, problems, args: ['--profile=pffffffff', '--profile=../default'] });
    app = session.app;
    ui = session.ui;
    d = makeDriver(app, ui);
    assertEqual(await ui.evaluate(() => window.NB.profile.name), 'Personal copy', 'an unknown id falls back to the last used profile');
    assertEqual(await windowCount(), 1, 'one window, no Profiles window');
    assertEqual(problems.length, problemsBefore, 'nothing was written to stderr or logged');
    assert(!fs.readdirSync(path.join(userDataDir, 'profiles')).some((name) => name === 'pffffffff'), 'no directory was created for the unknown id');
  });

  await step('profiles: the last profile standing can still not be deleted, and the others delete cleanly', async () => {
    const page = await profilesPage(ui);
    for (const name of ['Bookmarks only', 'Studio', 'Personal']) {
      const result = await page.evaluate((id) => window.nimbusPage.profiles.remove(id), idOf(name));
      assertEqual(JSON.stringify(result), JSON.stringify({ ok: true }), 'deleting ' + name);
    }
    await waitFor(async () => JSON.stringify(await cardNames(page)) === JSON.stringify(['Personal copy']), 'one card left');
    assertEqual(JSON.stringify(listDirs('profiles')), JSON.stringify([ids.copy]), 'only the remaining profile has a directory');
    // never opened in this run, so their partitions go at once ("default" included)
    assertEqual(JSON.stringify(listDirs('Partitions').filter((name) => /^nimbus/.test(name))), JSON.stringify(['nimbus-' + ids.copy]), 'the partitions of profiles that were not open are removed immediately');
    assertEqual(JSON.stringify(registry().pendingDeletes), '[]', 'nothing is left for the next start');
    assertEqual(JSON.stringify(await page.evaluate((id) => window.nimbusPage.profiles.remove(id), ids.copy)), JSON.stringify({ ok: false, error: 'last' }), 'the last profile cannot be deleted');
    await waitFor(async () => !(await chipState(ui)).labelShown, 'the chip to drop its label with one profile left');
    assert(!/Personal copy/.test((await chipState(ui)).windowTitle), 'and the window title to drop the profile name', (await chipState(ui)).windowTitle);
    assertEqual(await page.locator('#ask-switch').isDisabled(), true, 'the start-up switch is disabled again');
  });

  return session;
};
