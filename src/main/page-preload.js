'use strict';

/**
 * Preload for every tab. Web pages get nothing from it: window.nimbusPage is
 * exposed only to top-level nimbus:// documents, and the main process checks
 * the sender frame again on every call. Runs sandboxed.
 */

const { contextBridge, ipcRenderer } = require('electron');

function isTopFrame() {
  try {
    return window === window.top;
  } catch (err) {
    return false;
  }
}

if (location.protocol === 'nimbus:' && isTopFrame()) {
  const invoke = function (channel) {
    return function () {
      const args = Array.prototype.slice.call(arguments);
      return ipcRenderer.invoke.apply(ipcRenderer, ['nimbus:' + channel].concat(args));
    };
  };

  /** Subscribe to a main -> page channel; returns an unsubscribe function. */
  const subscribe = function (channel, callback) {
    if (typeof callback !== 'function') return function () {};
    const listener = function (event, payload) {
      callback(payload);
    };
    ipcRenderer.on(channel, listener);
    return function () {
      ipcRenderer.removeListener(channel, listener);
    };
  };

  let bootstrap = null;
  try {
    bootstrap = ipcRenderer.sendSync('nimbus:bootstrap:page');
  } catch (err) {
    bootstrap = null;
  }
  if (!bootstrap) bootstrap = { settings: null, isPrivate: false, platform: process.platform, profile: null, picker: false };

  // Profile management exists only on nimbus://profiles/ (and main checks the
  // sender again on every call).
  const profiles = location.hostname === 'profiles' ? {
    list: invoke('profiles:list'),
    create: invoke('profiles:create'),
    update: invoke('profiles:update'),
    remove: invoke('profiles:remove'),
    open: invoke('profiles:open'),
    setAskAtStartup: invoke('profiles:setAskAtStartup'),
    clone: invoke('profiles:clone'),
    cancelClone: invoke('profiles:cancelClone'),
    onChange: function (callback) { return subscribe('nimbus:profiles:changed', callback); },
    onCloneProgress: function (callback) { return subscribe('nimbus:profiles:cloneProgress', callback); }
  } : null;

  if (bootstrap.picker) {
    // The stand-alone Profiles window belongs to no profile: nothing but the
    // profiles namespace would be answered there.
    contextBridge.exposeInMainWorld('nimbusPage', {
      bootstrap: bootstrap,
      isPrivate: false,
      profiles: profiles
    });
  } else {
    const api = {
      bootstrap: bootstrap,
      isPrivate: !!bootstrap.isPrivate,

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

      data: {
        clear: invoke('data:clear')
      },

      suggest: {
        search: invoke('suggest:search')
      },

      shortcuts: {
        list: invoke('shortcuts:list'),
        save: invoke('shortcuts:save')
      },

      openUrl: invoke('page:openUrl'),
      chooseDownloadFolder: invoke('page:chooseDownloadFolder'),
      appInfo: invoke('page:appInfo')
    };
    if (profiles) api.profiles = profiles;
    contextBridge.exposeInMainWorld('nimbusPage', api);
  }
}
