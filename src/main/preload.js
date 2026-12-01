'use strict';

/**
 * Preload for the browser UI (src/renderer/index.html).
 * Exposes window.nimbus through the context bridge. Runs sandboxed: only the
 * `electron` module is available here.
 */

const { contextBridge, ipcRenderer } = require('electron');

function isTopFrame() {
  try {
    return window === window.top;
  } catch (err) {
    return false;
  }
}

const PRIVATE_FLAG = '--nimbus-private';

function invoke(channel) {
  return function () {
    const args = Array.prototype.slice.call(arguments);
    return ipcRenderer.invoke.apply(ipcRenderer, ['nimbus:' + channel].concat(args));
  };
}

/** Subscribe to a main -> UI channel; returns an unsubscribe function. */
function subscribe(channel, callback) {
  if (typeof callback !== 'function') return function () {};
  const listener = function (event, payload) {
    callback(payload);
  };
  ipcRenderer.on(channel, listener);
  return function () {
    ipcRenderer.removeListener(channel, listener);
  };
}

const UI_EVENTS = {
  'command': 'nimbus:ui:command',
  'open-tab': 'nimbus:ui:open-tab',
  'fullscreen-changed': 'nimbus:ui:fullscreen-changed',
  'maximize-changed': 'nimbus:ui:maximize-changed',
  'tab-drag': 'nimbus:ui:tab-drag',
  'tab-adopt': 'nimbus:ui:tab-adopt'
};

if (location.protocol === 'file:' && isTopFrame()) {
  const argvPrivate = process.argv.indexOf(PRIVATE_FLAG) !== -1;
  let bootstrap = null;
  try {
    bootstrap = ipcRenderer.sendSync('nimbus:bootstrap:chrome');
  } catch (err) {
    bootstrap = null;
  }
  if (!bootstrap) {
    bootstrap = {
      settings: null,
      isPrivate: argvPrivate,
      platform: process.platform,
      partition: argvPrivate ? '' : 'persist:nimbus',
      profile: { id: 'default', name: 'Personal', accent: 'rain', glyph: 'initial' },
      profileCount: 1
    };
  }

  contextBridge.exposeInMainWorld('nimbus', {
    bootstrap: bootstrap,

    win: {
      isPrivate: !!bootstrap.isPrivate,
      platform: bootstrap.platform,
      minimize: invoke('win:minimize'),
      toggleMaximize: invoke('win:toggleMaximize'),
      close: invoke('win:close'),
      toggleFullscreen: invoke('win:toggleFullscreen'),
      newWindow: invoke('win:newWindow'),
      newPrivateWindow: invoke('win:newPrivateWindow'),
      setTitleBarTheme: invoke('win:setTitleBarTheme')
    },

    settings: {
      get: invoke('settings:get'),
      set: invoke('settings:set'),
      onChange: function (callback) { return subscribe('nimbus:settings:changed', callback); }
    },

    bookmarks: {
      list: invoke('bookmarks:list'),
      add: invoke('bookmarks:add'),
      addFolder: invoke('bookmarks:addFolder'),
      update: invoke('bookmarks:update'),
      remove: invoke('bookmarks:remove'),
      move: invoke('bookmarks:move'),
      findByUrl: invoke('bookmarks:findByUrl'),
      onChange: function (callback) { return subscribe('nimbus:bookmarks:changed', callback); }
    },

    history: {
      search: invoke('history:search'),
      remove: invoke('history:remove'),
      clear: invoke('history:clear'),
      suggest: invoke('history:suggest'),
      topSites: invoke('history:topSites'),
      onChange: function (callback) { return subscribe('nimbus:history:changed', callback); }
    },

    downloads: {
      list: invoke('downloads:list'),
      pause: invoke('downloads:pause'),
      resume: invoke('downloads:resume'),
      cancel: invoke('downloads:cancel'),
      open: invoke('downloads:open'),
      showInFolder: invoke('downloads:showInFolder'),
      remove: invoke('downloads:remove'),
      clearFinished: invoke('downloads:clearFinished'),
      onUpdate: function (callback) { return subscribe('nimbus:downloads:updated', callback); }
    },

    session: {
      load: invoke('session:load'),
      save: invoke('session:save')
    },

    suggest: {
      search: invoke('suggest:search')
    },

    data: {
      clear: invoke('data:clear')
    },

    // An icon address in, a data: URL (or '') out: main does the fetching.
    favicons: {
      resolve: invoke('favicons:resolve')
    },

    menu: {
      popup: invoke('menu:popup')
    },

    // Moving a tab out of this window. Main decides where it goes: a new
    // window of this window's profile, or the window under the pointer.
    tabs: {
      moveToNewWindow: invoke('tabs:moveToNewWindow'),
      dragStart: invoke('tabs:dragStart'),
      dragMove: invoke('tabs:dragMove'),
      dragEnd: invoke('tabs:dragEnd'),
      drop: invoke('tabs:drop'),
      adopted: invoke('tabs:adopted')
    },

    // The profile is the window's own; main never takes it from a payload.
    profiles: {
      list: invoke('profiles:list'),
      open: invoke('profiles:open'),
      onChange: function (callback) { return subscribe('nimbus:profiles:changed', callback); }
    },

    // Site names and usernames only: no channel here ever carries a password.
    passwords: {
      resolveOffer: invoke('passwords:resolveOffer'),
      fill: invoke('passwords:fill'),
      setPickerArmed: invoke('passwords:setPickerArmed'),
      dismissPicker: invoke('passwords:dismissPicker'),
      tabHidden: invoke('passwords:tabHidden'),
      onOffer: function (callback) { return subscribe('nimbus:passwords:offer', callback); },
      onOfferEnded: function (callback) { return subscribe('nimbus:passwords:offerEnded', callback); },
      onFillOffer: function (callback) { return subscribe('nimbus:passwords:fillOffer', callback); },
      onFillEnded: function (callback) { return subscribe('nimbus:passwords:fillEnded', callback); }
    },

    // Toolbar buttons of the window's own profile; installing and managing
    // extensions is possible only from nimbus://extensions/.
    extensions: {
      list: invoke('extensions:list'),
      setPinned: invoke('extensions:setPinned'),
      onChange: function (callback) { return subscribe('nimbus:extensions:changed', callback); },
      onPopupSize: function (callback) { return subscribe('nimbus:extensions:popupSize', callback); }
    },

    // Only whether an update is waiting, and the restart the user asks for.
    updates: {
      status: invoke('updates:status'),
      restart: invoke('updates:restart'),
      onChange: function (callback) { return subscribe('nimbus:updates:changed', callback); }
    },

    permissions: {
      onRequest: function (callback) { return subscribe('nimbus:permissions:request', callback); },
      respond: invoke('permissions:respond')
    },

    on: function (eventName, callback) {
      const channel = Object.prototype.hasOwnProperty.call(UI_EVENTS, eventName) ? UI_EVENTS[eventName] : null;
      if (!channel) return function () {};
      return subscribe(channel, callback);
    }
  });
}
