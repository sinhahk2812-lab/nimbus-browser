/* Standalone fallback for window.nimbus.
 *
 * In the real app the preload script defines window.nimbus before this file
 * runs and this file does nothing. When index.html is opened directly in a
 * browser (layout checks, automated screenshots) it supplies an in-memory
 * implementation of the same contract. Query parameters:
 *   ?private=1  ?theme=light|dark|system  ?accent=sky  ?density=compact
 *   ?platform=darwin|win32|linux  ?bar=0  ?tabs=N
 *   ?profiles=1 (a single profile; default: two)  ?profile=work (this window's profile)
 */
(function () {
  'use strict';
  if (window.nimbus) return;

  var params = new URLSearchParams(location.search);
  var isPrivate = params.get('private') === '1';
  var platform = params.get('platform') || 'linux';

  function Emitter() {
    this.map = {};
  }
  Emitter.prototype.on = function (name, cb) {
    var list = this.map[name] || (this.map[name] = []);
    list.push(cb);
    return function () {
      var i = list.indexOf(cb);
      if (i >= 0) list.splice(i, 1);
    };
  };
  Emitter.prototype.emit = function (name, payload) {
    (this.map[name] || []).slice().forEach(function (cb) {
      cb(payload);
    });
  };
  var bus = new Emitter();
  var ok = function (v) {
    return Promise.resolve(v);
  };
  var clone = function (v) {
    return JSON.parse(JSON.stringify(v));
  };

  var settings = {
    theme: params.get('theme') || 'light',
    accent: params.get('accent') || 'rain',
    density: params.get('density') || 'comfortable',
    showBookmarksBar: params.get('bar') !== '0',
    showHomeButton: params.get('home') === '1',
    searchEngine: 'duckduckgo',
    searchEngines: [
      { id: 'duckduckgo', name: 'DuckDuckGo', searchUrl: 'https://duckduckgo.com/?q=%s', suggestUrl: '' },
      { id: 'google', name: 'Google', searchUrl: 'https://www.google.com/search?q=%s', suggestUrl: '' }
    ],
    startup: 'newtab',
    startupUrl: '',
    homeUrl: '',
    downloadPath: '/home/you/Downloads',
    askWhereToSave: false,
    doNotTrack: false,
    blockThirdPartyCookies: false,
    searchSuggestions: true,
    offerToSavePasswords: true,
    offerToFillPasswords: true,
    allowWeakPasswordStorage: false
  };

  var now = Date.now();
  var seq = 100;
  var nodes = [
    { id: 'bar', type: 'folder', title: 'Bookmarks bar', parentId: null, index: 0, createdAt: now },
    { id: 'other', type: 'folder', title: 'Other bookmarks', parentId: null, index: 1, createdAt: now },
    { id: 'b1', type: 'bookmark', title: 'Wikipedia', url: 'https://www.wikipedia.org/', parentId: 'bar', index: 0, createdAt: now },
    { id: 'b2', type: 'bookmark', title: 'Weather radar', url: 'https://weather.example.org/radar', parentId: 'bar', index: 1, createdAt: now },
    { id: 'f1', type: 'folder', title: 'Recipes', parentId: 'bar', index: 2, createdAt: now },
    { id: 'b3', type: 'bookmark', title: 'Sourdough starter guide', url: 'https://bread.example.com/sourdough', parentId: 'f1', index: 0, createdAt: now },
    { id: 'f2', type: 'folder', title: 'Soups', parentId: 'f1', index: 1, createdAt: now },
    { id: 'b4', type: 'bookmark', title: 'Leek and potato', url: 'https://soup.example.com/leek', parentId: 'f2', index: 0, createdAt: now },
    { id: 'b5', type: 'bookmark', title: 'MDN Web Docs', url: 'https://developer.mozilla.org/en-US/', parentId: 'bar', index: 3, createdAt: now },
    { id: 'b6', type: 'bookmark', title: 'Trains to the coast', url: 'https://rail.example.net/coast', parentId: 'bar', index: 4, createdAt: now },
    { id: 'b7', type: 'bookmark', title: 'A very long bookmark title that will need an ellipsis', url: 'https://long.example.com/', parentId: 'bar', index: 5, createdAt: now }
  ];
  var history = [
    { id: 'h1', url: 'https://example.com/', title: 'Example Domain', favicon: '', lastVisit: now - 3600e3, visitCount: 12 },
    { id: 'h2', url: 'https://en.wikipedia.org/wiki/Nimbus_cloud', title: 'Nimbus cloud - Wikipedia', favicon: '', lastVisit: now - 7200e3, visitCount: 4 },
    { id: 'h3', url: 'https://news.example.org/weather/storm-front', title: 'Storm front moves in from the west', favicon: '', lastVisit: now - 86400e3 * 2, visitCount: 2 },
    { id: 'h4', url: 'https://developer.mozilla.org/en-US/docs/Web/CSS', title: 'CSS: Cascading Style Sheets | MDN', favicon: '', lastVisit: now - 86400e3, visitCount: 30 }
  ];
  var downloads = params.get('downloads') === '0' ? [] : [
    { id: 'd1', url: 'https://files.example.com/atlas-of-clouds.pdf', filename: 'atlas-of-clouds-second-edition-print.pdf', path: '/home/you/Downloads/atlas.pdf', state: 'progressing', received: 13002342, total: 83886080, startedAt: now - 9000, speed: 2202009 },
    { id: 'd2', url: 'https://files.example.com/radar.zip', filename: 'radar-frames.zip', path: '/home/you/Downloads/radar-frames.zip', state: 'completed', received: 4404019, total: 4404019, startedAt: now - 600000, speed: 0 },
    { id: 'd3', url: 'https://files.example.com/broken.iso', filename: 'broken.iso', path: '/home/you/Downloads/broken.iso', state: 'interrupted', received: 100, total: 5000, startedAt: now - 900000, speed: 0 }
  ];

  function children(parentId) {
    return nodes.filter(function (n) { return n.parentId === parentId; }).sort(function (a, b) { return a.index - b.index; });
  }
  function reindex(parentId) {
    children(parentId).forEach(function (n, i) { n.index = i; });
  }
  function changedBookmarks() {
    setTimeout(function () { bus.emit('bookmarks', undefined); }, 0);
  }
  function tokensMatch(entry, q) {
    var hay = ((entry.title || '') + ' ' + (entry.url || '')).toLowerCase();
    return q.toLowerCase().split(/\s+/).filter(Boolean).every(function (t) { return hay.indexOf(t) >= 0; });
  }
  function emitDownloads(reason, id) {
    bus.emit('downloads', { reason: reason, id: id, list: clone(downloads) });
  }

  var nTabs = parseInt(params.get('tabs') || '0', 10);
  var sessionTabs = [];
  if (nTabs > 0) {
    var samples = [
      ['https://en.wikipedia.org/wiki/Nimbus_cloud', 'Nimbus cloud - Wikipedia'],
      ['https://example.com/', 'Example Domain'],
      ['http://plain.example.org/notes', 'Plain notes'],
      ['nimbus://settings/', 'Settings'],
      ['https://developer.mozilla.org/en-US/docs/Web/CSS', 'CSS: Cascading Style Sheets | MDN']
    ];
    for (var i = 0; i < nTabs; i++) {
      var s = samples[i % samples.length];
      sessionTabs.push({ url: s[0], title: s[1], pinned: params.get('pinned') === '1' && i === 0 });
    }
  } else {
    sessionTabs.push({ url: 'nimbus://newtab/', title: 'New tab', pinned: false });
  }

  /* two profiles, as the features spec asks of the mock */
  var profiles = [
    { id: 'default', name: 'Personal', accent: 'rain', glyph: 'initial', createdAt: now - 86400e3 * 30 },
    { id: 'p3f9a1c2e', name: 'Work', accent: 'sky', glyph: 'briefcase', createdAt: now - 86400e3 * 3 }
  ];
  if (params.get('profiles') === '1') profiles.length = 1;
  var currentProfile = (params.get('profile') === 'work' && profiles[1]) || profiles[0];
  if (params.get('accent')) currentProfile.accent = settings.accent;
  else settings.accent = currentProfile.accent;
  function profileList() {
    return {
      profiles: profiles.map(function (p) {
        var mine = p.id === currentProfile.id;
        return { id: p.id, name: p.name, accent: p.accent, glyph: p.glyph, createdAt: p.createdAt, windows: mine ? 1 : 0, normalWindows: mine && !isPrivate ? 1 : 0, isCurrent: mine };
      }),
      currentId: currentProfile.id,
      lastUsedId: currentProfile.id,
      askAtStartup: false,
      job: null
    };
  }

  window.nimbus = {
    __mock: true,
    bootstrap: {
      settings: clone(settings),
      isPrivate: isPrivate,
      platform: platform,
      partition: isPrivate ? 'nimbus-private-1' : (currentProfile.id === 'default' ? 'persist:nimbus' : 'persist:nimbus-' + currentProfile.id),
      profile: { id: currentProfile.id, name: currentProfile.name, accent: currentProfile.accent, glyph: currentProfile.glyph },
      profileCount: profiles.length
    },
    win: {
      isPrivate: isPrivate,
      platform: platform,
      minimize: function () { return ok(); },
      toggleMaximize: function () { return ok(); },
      close: function () { return ok(); },
      toggleFullscreen: function () {
        window.nimbus.__fs = !window.nimbus.__fs;
        bus.emit('fullscreen-changed', { on: window.nimbus.__fs });
        return ok();
      },
      newWindow: function () { return ok(); },
      newPrivateWindow: function () { return ok(); },
      setTitleBarTheme: function () { return ok(); }
    },
    settings: {
      get: function () { return ok(clone(settings)); },
      set: function (patch) {
        Object.keys(patch || {}).forEach(function (k) { if (k in settings) settings[k] = patch[k]; });
        var s = clone(settings);
        setTimeout(function () { bus.emit('settings', s); }, 0);
        return ok(s);
      },
      onChange: function (cb) { return bus.on('settings', cb); }
    },
    bookmarks: {
      list: function () { return ok(clone(nodes)); },
      add: function (o) {
        var parentId = o.parentId || 'bar';
        var n = { id: 'b' + (++seq), type: 'bookmark', title: o.title || '', url: o.url, favicon: o.favicon || '', parentId: parentId, index: children(parentId).length, createdAt: Date.now() };
        nodes.push(n);
        changedBookmarks();
        return ok(clone(n));
      },
      addFolder: function (o) {
        var parentId = o.parentId || 'bar';
        var n = { id: 'f' + (++seq), type: 'folder', title: o.title || '', parentId: parentId, index: children(parentId).length, createdAt: Date.now() };
        nodes.push(n);
        changedBookmarks();
        return ok(clone(n));
      },
      update: function (id, patch) {
        var n = nodes.find(function (x) { return x.id === id; });
        if (!n || n.parentId === null) return ok(null);
        ['title', 'url', 'favicon'].forEach(function (k) { if (patch && k in patch) n[k] = patch[k]; });
        changedBookmarks();
        return ok(clone(n));
      },
      remove: function (id) {
        var n = nodes.find(function (x) { return x.id === id; });
        if (!n || n.parentId === null) return ok(false);
        var drop = [id];
        for (var i = 0; i < drop.length; i++) {
          nodes.forEach(function (x) { if (x.parentId === drop[i]) drop.push(x.id); });
        }
        nodes = nodes.filter(function (x) { return drop.indexOf(x.id) < 0; });
        reindex(n.parentId);
        changedBookmarks();
        return ok(true);
      },
      move: function (id, to) {
        var n = nodes.find(function (x) { return x.id === id; });
        if (!n || n.parentId === null) return ok(null);
        var from = n.parentId;
        n.parentId = '__moving__';
        reindex(from);
        var sibs = children(to.parentId);
        var idx = Math.max(0, Math.min(to.index == null ? sibs.length : to.index, sibs.length));
        sibs.splice(idx, 0, n);
        n.parentId = to.parentId;
        sibs.forEach(function (x, i) { x.index = i; });
        changedBookmarks();
        return ok(clone(n));
      },
      findByUrl: function (url) {
        var n = nodes.find(function (x) { return x.type === 'bookmark' && x.url === url; });
        return ok(n ? clone(n) : null);
      },
      onChange: function (cb) { return bus.on('bookmarks', cb); }
    },
    history: {
      search: function (o) {
        var q = (o && o.query) || '';
        return ok(clone(history.filter(function (h) { return tokensMatch(h, q); })));
      },
      remove: function (id) {
        var before = history.length;
        history = history.filter(function (h) { return h.id !== id; });
        return ok(history.length !== before);
      },
      clear: function () { var n = history.length; history = []; return ok(n); },
      suggest: function (q, limit) {
        return ok(clone(history.filter(function (h) { return tokensMatch(h, q); }).slice(0, limit || 8)));
      },
      topSites: function (limit) { return ok(clone(history.slice(0, limit || 8))); },
      onChange: function (cb) { return bus.on('history', cb); }
    },
    downloads: {
      list: function () { return ok(clone(downloads)); },
      pause: function (id) {
        var d = downloads.find(function (x) { return x.id === id; });
        if (!d || d.state !== 'progressing') return ok(false);
        d.state = 'paused'; d.speed = 0; emitDownloads('progress', id); return ok(true);
      },
      resume: function (id) {
        var d = downloads.find(function (x) { return x.id === id; });
        if (!d || d.state !== 'paused') return ok(false);
        d.state = 'progressing'; d.speed = 1500000; emitDownloads('progress', id); return ok(true);
      },
      cancel: function (id) {
        var d = downloads.find(function (x) { return x.id === id; });
        if (!d) return ok(false);
        d.state = 'cancelled'; d.speed = 0; emitDownloads('done', id); return ok(true);
      },
      open: function (id) { return ok(id !== 'd2' ? true : false); },
      showInFolder: function () { return ok(true); },
      remove: function (id) {
        downloads = downloads.filter(function (x) { return x.id !== id; });
        emitDownloads('removed', id);
        return ok(true);
      },
      clearFinished: function () {
        var before = downloads.length;
        downloads = downloads.filter(function (x) { return x.state === 'progressing' || x.state === 'paused'; });
        emitDownloads('cleared', null);
        return ok(before - downloads.length);
      },
      onUpdate: function (cb) { return bus.on('downloads', cb); }
    },
    session: {
      load: function () { return ok({ tabs: clone(sessionTabs), activeIndex: Math.min(parseInt(params.get('active') || '0', 10), sessionTabs.length - 1) }); },
      save: function (state) { window.nimbus.__savedSession = state; return ok(); }
    },
    suggest: {
      search: function (q) {
        if (isPrivate || !settings.searchSuggestions) return ok([]);
        return new Promise(function (resolve) {
          setTimeout(function () { resolve([q + ' weather', q + ' meaning', q + ' forecast tomorrow']); }, 60);
        });
      }
    },
    data: { clear: function () { return ok({ ok: true }); } },
    menu: { popup: function () { return ok(null); } },
    tabs: {
      moveToNewWindow: function () { return ok({ ok: false, reason: 'no-window' }); },
      dragStart: function () { return ok(); },
      dragMove: function () { return ok(); },
      dragEnd: function () { return ok(); },
      drop: function () { return ok({ ok: false, reason: 'nowhere' }); },
      adopted: function () { return ok(false); }
    },
    profiles: {
      list: function () { return ok(profileList()); },
      open: function (id) {
        return ok(profiles.some(function (p) { return p.id === id; }) ? { ok: true } : { ok: false, error: 'not-found' });
      },
      onChange: function (cb) { return bus.on('profiles', cb); }
    },
    /* three saved logins live in main; this document only ever sees sites and usernames */
    passwords: {
      resolveOffer: function (offerId, action, edits) { window.nimbus.__lastOffer = { offerId: offerId, action: action, edits: edits }; return ok({ ok: true }); },
      fill: function (webContentsId, token, loginId) { window.nimbus.__lastFill = { webContentsId: webContentsId, token: token, loginId: loginId }; return ok({ ok: true }); },
      setPickerArmed: function () { return ok(); },
      dismissPicker: function () { return ok(); },
      tabHidden: function () { return ok(); },
      onOffer: function (cb) { return bus.on('password-offer', cb); },
      onOfferEnded: function (cb) { return bus.on('password-offer-ended', cb); },
      onFillOffer: function (cb) { return bus.on('password-fill-offer', cb); },
      onFillEnded: function (cb) { return bus.on('password-fill-ended', cb); }
    },
    updates: {
      status: function () { return ok({ state: 'idle', version: '' }); },
      restart: function () { return ok(false); },
      onChange: function () { return function () {}; }
    },
    /* two extensions of this profile: one pinned with a popup, one without a popup */
    extensions: (function () {
      var items = isPrivate ? [] : [
        { id: 'dbmfcoekclfaeppnhbhemjdckkhghdli', name: 'Reading ruler', title: 'Reading ruler', icon: null, pinned: true, popupUrl: 'about:blank' },
        { id: 'cjpalhdlnbpafiamejdnhcphjbkeiagm', name: 'Tab tidy (dev)', title: 'Tab tidy (dev)', icon: null, pinned: false, popupUrl: null }
      ];
      return {
        list: function () { return ok(clone(items)); },
        setPinned: function (id, pinned) {
          var item = items.filter(function (entry) { return entry.id === id; })[0];
          if (!item) return ok({ ok: false, error: 'not-found' });
          if (pinned && !item.popupUrl) return ok({ ok: false, error: 'no-popup' });
          item.pinned = !!pinned;
          bus.emit('extensions', clone(items));
          return ok({ ok: true });
        },
        onChange: function (cb) { return bus.on('extensions', cb); },
        onPopupSize: function (cb) { return bus.on('extension-popup-size', cb); }
      };
    })(),
    permissions: {
      onRequest: function (cb) { return bus.on('permission', cb); },
      respond: function (id, allow, remember) { window.nimbus.__lastPermission = { id: id, allow: allow, remember: remember }; return ok(); }
    },
    on: function (event, cb) { return bus.on(event, cb); },
    __emit: function (name, payload) { bus.emit(name, payload); }
  };
})();
