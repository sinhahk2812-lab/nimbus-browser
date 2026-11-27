'use strict';

/**
 * Application menu and keyboard shortcuts (spec section 7.1).
 *
 * Primary shortcuts are menu accelerators, so they work wherever focus is,
 * including inside a page. A menu item has a single accelerator, so secondary
 * keys (F5, Ctrl+F4, Alt+D, …) are caught with 'before-input-event' on the
 * browser UI and on every tab; those events are swallowed, which also stops
 * any menu accelerator for the same key, so every key fires exactly once.
 *
 * The menu bar is visible on macOS only.
 */

const { Menu, app } = require('electron');

const isMac = process.platform === 'darwin';

const INTERNAL_PAGE_FOR_COMMAND = {
  'open-history': 'nimbus://history/',
  'open-downloads': 'nimbus://downloads/',
  'open-bookmarks': 'nimbus://bookmarks/',
  'open-settings': 'nimbus://settings/',
  'open-profiles': 'nimbus://profiles/',
  'open-passwords': 'nimbus://passwords/',
  'open-extensions': 'nimbus://extensions/'
};

function create(ctx) {
  /** The profile whose settings the installed menu reflects. */
  let builtFor = null;

  function targetRecord(baseWindow) {
    return ctx.windows.byWindow(baseWindow) || ctx.windows.lastFocused();
  }

  /** Profile for a window opened from the menu: the focused window's, else the last used one. */
  function profileFor(baseWindow) {
    const record = targetRecord(baseWindow);
    return record ? record.profileId : ctx.profiles.lastUsedId();
  }

  /** A window for a menu command given while no window exists (macOS). */
  function windowForCommand(list) {
    const choice = ctx.profiles.startupChoice(null);
    if (choice.picker) ctx.picker.open(list);
    else ctx.windows.createWindow({ profileId: choice.profileId, urls: list });
  }

  function sendCommand(name, arg, baseWindow) {
    const record = targetRecord(baseWindow);
    if (!record) {
      // No window (macOS with every window closed): commands that open
      // something get a fresh window, the rest have nothing to act on.
      if (name === 'new-tab') windowForCommand([]);
      else if (name === 'profile-menu') ctx.picker.open();
      else if (INTERNAL_PAGE_FOR_COMMAND[name]) windowForCommand([INTERNAL_PAGE_FOR_COMMAND[name]]);
      return;
    }
    ctx.windows.send(record, 'nimbus:ui:command', arg === undefined ? { name } : { name, arg });
  }

  function command(label, name, accelerator, arg) {
    const item = { label, click: (menuItem, baseWindow) => sendCommand(name, arg, baseWindow) };
    if (accelerator) item.accelerator = accelerator;
    return item;
  }

  function openAbout(baseWindow) {
    const record = targetRecord(baseWindow);
    if (record) {
      ctx.windows.openTab(record, 'nimbus://settings/#about', false);
      ctx.windows.focus(record);
    } else {
      windowForCommand(['nimbus://settings/#about']);
    }
  }

  function closeWindow(baseWindow) {
    const record = targetRecord(baseWindow);
    if (record && !record.win.isDestroyed()) record.win.close();
  }

  function minimizeWindow(baseWindow) {
    const record = targetRecord(baseWindow);
    if (record && !record.win.isDestroyed()) record.win.minimize();
  }

  function buildTemplate(settings) {
    const template = [];

    if (isMac) {
      template.push({
        label: 'Nimbus',
        submenu: [
          { label: 'About Nimbus', click: (item, win) => openAbout(win) },
          { type: 'separator' },
          command('Settings…', 'open-settings', 'Cmd+,'),
          { type: 'separator' },
          { role: 'services' },
          { type: 'separator' },
          { role: 'hide', label: 'Hide Nimbus' },
          { role: 'hideOthers' },
          { role: 'unhide' },
          { type: 'separator' },
          { label: 'Quit Nimbus', accelerator: 'Cmd+Q', click: () => app.quit() }
        ]
      });
    }

    const fileMenu = [
      command('New tab', 'new-tab', 'CmdOrCtrl+T'),
      {
        label: 'New window',
        accelerator: 'CmdOrCtrl+N',
        click: (item, win) => ctx.windows.createWindow({ profileId: profileFor(win) })
      },
      {
        label: 'New private window',
        accelerator: 'CmdOrCtrl+Shift+N',
        click: (item, win) => ctx.windows.createWindow({ profileId: profileFor(win), isPrivate: true })
      },
      command('Profiles…', 'profile-menu', 'CmdOrCtrl+Shift+M'),
      command('Open location…', 'focus-omnibox', 'CmdOrCtrl+L'),
      { type: 'separator' },
      command('Close tab', 'close-tab', 'CmdOrCtrl+W'),
      { label: 'Close window', accelerator: 'CmdOrCtrl+Shift+W', click: (item, win) => closeWindow(win) },
      { type: 'separator' },
      command('Print…', 'print', 'CmdOrCtrl+P')
    ];
    if (!isMac) {
      fileMenu.push(
        { type: 'separator' },
        command('Settings', 'open-settings', 'Ctrl+,'),
        { type: 'separator' },
        { label: 'Quit', accelerator: 'Ctrl+Q', click: () => app.quit() }
      );
    }
    template.push({ label: 'File', submenu: fileMenu });

    template.push({
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'pasteAndMatchStyle' },
        { role: 'delete' },
        { role: 'selectAll' },
        { type: 'separator' },
        command('Find in page…', 'find', 'CmdOrCtrl+F'),
        command('Find next', 'find-next', 'CmdOrCtrl+G'),
        command('Find previous', 'find-prev', 'CmdOrCtrl+Shift+G')
      ]
    });

    template.push({
      label: 'View',
      submenu: [
        command('Reload', 'reload', 'CmdOrCtrl+R'),
        command('Reload ignoring cache', 'hard-reload', 'CmdOrCtrl+Shift+R'),
        command('Stop', 'stop'),
        { type: 'separator' },
        command('Zoom in', 'zoom-in', 'CmdOrCtrl+Plus'),
        command('Zoom out', 'zoom-out', 'CmdOrCtrl+-'),
        command('Reset zoom', 'zoom-reset', 'CmdOrCtrl+0'),
        { type: 'separator' },
        command('Full screen', 'fullscreen', isMac ? 'Ctrl+Cmd+F' : 'F11'),
        {
          label: 'Show bookmarks bar',
          type: 'checkbox',
          checked: !!settings.showBookmarksBar,
          accelerator: 'CmdOrCtrl+Shift+B',
          click: (item, win) => sendCommand('toggle-bookmarks-bar', undefined, win)
        },
        { type: 'separator' },
        command('View page source', 'view-source', isMac ? 'Cmd+Alt+U' : 'Ctrl+U'),
        command('Developer tools', 'devtools', isMac ? 'Cmd+Alt+I' : 'F12')
      ]
    });

    template.push({
      label: 'History',
      submenu: [
        command('Back', 'back', isMac ? 'Cmd+[' : 'Alt+Left'),
        command('Forward', 'forward', isMac ? 'Cmd+]' : 'Alt+Right'),
        command('Home', 'home', isMac ? 'Cmd+Shift+H' : 'Alt+Home'),
        { type: 'separator' },
        command('Reopen closed tab', 'reopen-tab', 'CmdOrCtrl+Shift+T'),
        command('Show history', 'open-history', isMac ? 'Cmd+Y' : 'Ctrl+H')
      ]
    });

    template.push({
      label: 'Bookmarks',
      submenu: [
        command('Bookmark this page', 'bookmark-page', 'CmdOrCtrl+D'),
        command('Show bookmarks', 'open-bookmarks', isMac ? 'Cmd+Alt+B' : 'Ctrl+Shift+O')
      ]
    });

    const tabMenu = [
      command('Next tab', 'next-tab', 'Ctrl+Tab'),
      command('Previous tab', 'prev-tab', 'Ctrl+Shift+Tab'),
      { type: 'separator' },
      command('Duplicate tab', 'duplicate-tab'),
      command('Pin tab', 'pin-tab'),
      // Control+M on every platform: on macOS Cmd+M stays the system's "minimise".
      command('Mute tab', 'mute-tab', 'Ctrl+M'),
      { type: 'separator' }
    ];
    for (let n = 1; n <= 8; n += 1) tabMenu.push(command('Tab ' + n, 'select-tab', 'CmdOrCtrl+' + n, n));
    tabMenu.push(command('Last tab', 'select-tab', 'CmdOrCtrl+9', 9));
    template.push({ label: 'Tab', submenu: tabMenu });

    const windowMenu = [
      // The minimize role brings its own accelerator, CmdOrCtrl+M, which on
      // Windows and Linux would take Ctrl+M away from "Mute tab". Only macOS
      // has that shortcut, so elsewhere the item is a plain one without a key.
      isMac
        ? { role: 'minimize', label: 'Minimise' }
        : { label: 'Minimise', click: (item, win) => minimizeWindow(win) },
      command('Downloads', 'open-downloads', isMac ? 'Cmd+Shift+J' : 'Ctrl+J'),
      command('Passwords', 'open-passwords'),
      command('Extensions', 'open-extensions')
    ];
    if (isMac) windowMenu.push({ role: 'zoom' }, { type: 'separator' }, { role: 'front' });
    const windowEntry = { label: 'Window', submenu: windowMenu };
    const helpEntry = { label: 'Help', submenu: [{ label: 'About Nimbus', click: (item, win) => openAbout(win) }] };
    if (isMac) {
      windowEntry.role = 'window';
      helpEntry.role = 'help';
    }
    template.push(windowEntry, helpEntry);

    return template;
  }

  /**
   * Build and install the menu. "Show bookmarks bar" is per profile while the
   * menu is app-wide, so it shows the state of `profileId` (default: the
   * profile it was last built for, else the last used one).
   */
  function install(profileId) {
    const id = profileId || builtFor || ctx.profiles.lastUsedId();
    const runtime = ctx.profiles.runtime(id) || ctx.profiles.runtime(ctx.profiles.lastUsedId());
    builtFor = runtime ? runtime.id : null;
    const settings = runtime ? runtime.store.settings.raw() : {};
    Menu.setApplicationMenu(Menu.buildFromTemplate(buildTemplate(settings)));
  }

  /** Rebuild when the focused window belongs to another profile than the menu shows. */
  function followProfile(profileId) {
    if (profileId && profileId !== builtFor) install(profileId);
  }

  /* -------------------------------------------------------------------- *
   * Secondary keys
   * -------------------------------------------------------------------- */

  function modifiers(input) {
    return (input.control ? 'C' : '') + (input.alt ? 'A' : '') + (input.shift ? 'S' : '') + (input.meta ? 'M' : '');
  }

  /** @returns {{name: string, arg?: number}|null} */
  function secondaryCommand(input) {
    const mods = modifiers(input);
    const key = input.key || '';
    const code = input.code || '';
    const primary = isMac ? 'M' : 'C';

    // Shared between platforms.
    if (mods === primary && (key === '=' || code === 'NumpadAdd')) return { name: 'zoom-in' };
    if (mods === primary && code === 'NumpadSubtract') return { name: 'zoom-out' };
    if (mods === primary && code === 'Numpad0') return { name: 'zoom-reset' };

    if (isMac) {
      if (mods === 'AM' && key === 'ArrowRight') return { name: 'next-tab' };
      if (mods === 'AM' && key === 'ArrowLeft') return { name: 'prev-tab' };
      return null;
    }

    if (mods === '' && key === 'F5') return { name: 'reload' };
    if ((mods === 'C' || mods === 'S') && key === 'F5') return { name: 'hard-reload' };
    if (mods === 'C' && key === 'F4') return { name: 'close-tab' };
    if (mods === 'C' && key === 'PageDown') return { name: 'next-tab' };
    if (mods === 'C' && key === 'PageUp') return { name: 'prev-tab' };
    if (mods === 'A' && code === 'KeyD') return { name: 'focus-omnibox' };
    if (mods === '' && key === 'F3') return { name: 'find-next' };
    if (mods === 'S' && key === 'F3') return { name: 'find-prev' };
    if (mods === 'CS' && code === 'KeyI') return { name: 'devtools' };
    return null;
  }

  /**
   * 'before-input-event' for a browser UI window (isGuest false) or one of
   * its tabs (isGuest true).
   */
  function handleInput(record, event, input, isGuest) {
    if (!input || input.type !== 'keyDown') return;
    if (isGuest && input.key === 'Escape' && modifiers(input) === '') {
      // Observed, never swallowed: the page still receives the key.
      if (!input.isAutoRepeat) ctx.windows.send(record, 'nimbus:ui:command', { name: 'escape' });
      return;
    }
    const match = secondaryCommand(input);
    if (!match) return;
    event.preventDefault();
    if (input.isAutoRepeat && match.name !== 'zoom-in' && match.name !== 'zoom-out' &&
        match.name !== 'next-tab' && match.name !== 'prev-tab' &&
        match.name !== 'find-next' && match.name !== 'find-prev') {
      return;
    }
    ctx.windows.send(record, 'nimbus:ui:command', { name: match.name });
  }

  return { install, followProfile, builtFor: () => builtFor, handleInput, sendCommand };
}

module.exports = { create };
