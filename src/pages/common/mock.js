/* ==========================================================================
 * Nimbus internal pages: standalone data  (nimbus://common/mock.js)
 *
 * Inside Nimbus the preload provides window.nimbusPage and this file does
 * nothing. When a page is opened on its own (design review, tests) it installs
 * window.NimbusMockPage: the same API backed by an in-memory, realistic data
 * set, including change events and download progress.
 *
 * Optional query switches for standalone use:
 *   ?mock-theme=dark|light  ?mock-accent=ember  ?mock-density=compact
 *   ?mock-private=1         ?mock-empty=1
 *   ?mock-profiles=1 (one profile; default two)   ?mock-picker=1 (Profiles window)
 *   ?mock-job=closing|preparing|copying|finishing|failed (a clone job on the Profiles page)
 * ========================================================================== */
(function () {
  'use strict';

  // Never inside Nimbus: a real nimbus:// page must not fall back to made-up data.
  if (window.nimbusPage || window.location.protocol === 'nimbus:') return;

  var params;
  try {
    params = new URLSearchParams(window.location.search);
  } catch (err) {
    params = new URLSearchParams('');
  }
  var EMPTY = params.get('mock-empty') === '1';
  var PRIVATE = params.get('mock-private') === '1';
  var MINUTE = 60 * 1000;
  var HOUR = 60 * MINUTE;
  var DAY = 24 * HOUR;
  var now = Date.now();

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function later(value) {
    return new Promise(function (resolve) {
      setTimeout(function () { resolve(clone(value === undefined ? null : value)); }, 20);
    }).then(function (v) { return value === undefined ? undefined : v; });
  }

  function emitter() {
    var listeners = [];
    return {
      on: function (callback) {
        if (typeof callback !== 'function') return function () {};
        listeners.push(callback);
        return function () {
          var index = listeners.indexOf(callback);
          if (index !== -1) listeners.splice(index, 1);
        };
      },
      emit: function (payload) {
        listeners.slice().forEach(function (listener) {
          setTimeout(function () { listener(payload === undefined ? undefined : clone(payload)); }, 0);
        });
      }
    };
  }

  // Small deterministic generator so the data set is the same on every load.
  var seed = 20261124;
  function random() {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  }

  function glyph(color, letter) {
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="' + color +
      '"/><text x="16" y="22" font-family="sans-serif" font-size="18" font-weight="700" text-anchor="middle" fill="#fff">' + letter + '</text></svg>';
    return 'data:image/svg+xml,' + encodeURIComponent(svg);
  }

  /* ------------------------------------------------------------- settings */
  var settings = {
    theme: params.get('mock-theme') || 'system',
    accent: params.get('mock-accent') || 'rain',
    density: params.get('mock-density') || 'comfortable',
    showBookmarksBar: true,
    showHomeButton: false,
    searchEngine: 'duckduckgo',
    searchEngines: [
      { id: 'duckduckgo', name: 'DuckDuckGo', searchUrl: 'https://duckduckgo.com/?q=%s', suggestUrl: 'https://duckduckgo.com/ac/?q=%s&type=list' },
      { id: 'google', name: 'Google', searchUrl: 'https://www.google.com/search?q=%s', suggestUrl: 'https://suggestqueries.google.com/complete/search?client=firefox&q=%s' },
      { id: 'bing', name: 'Bing', searchUrl: 'https://www.bing.com/search?q=%s', suggestUrl: 'https://api.bing.com/osjson.aspx?query=%s' },
      { id: 'brave', name: 'Brave Search', searchUrl: 'https://search.brave.com/search?q=%s', suggestUrl: 'https://search.brave.com/api/suggest?q=%s' },
      { id: 'ecosia', name: 'Ecosia', searchUrl: 'https://www.ecosia.org/search?q=%s', suggestUrl: 'https://ac.ecosia.org/autocomplete?q=%s&type=list' },
      { id: 'wikipedia', name: 'Wikipedia', searchUrl: 'https://en.wikipedia.org/w/index.php?search=%s', suggestUrl: 'https://en.wikipedia.org/w/api.php?action=opensearch&format=json&limit=6&search=%s' }
    ],
    startup: 'newtab',
    startupUrl: '',
    homeUrl: '',
    downloadPath: '/home/robin/Downloads',
    askWhereToSave: false,
    doNotTrack: false,
    blockThirdPartyCookies: false,
    searchSuggestions: true,
    offerToSavePasswords: true,
    offerToFillPasswords: true,
    allowWeakPasswordStorage: false
  };
  var settingsEvents = emitter();
  var VALID = {
    theme: ['system', 'light', 'dark'],
    accent: ['rain', 'sky', 'storm', 'dawn', 'ember', 'moss'],
    density: ['comfortable', 'compact'],
    startup: ['newtab', 'restore', 'page']
  };

  /* -------------------------------------------------------------- history */
  var SITES = [
    { url: 'https://www.openstreetmap.org/', title: 'OpenStreetMap', icon: glyph('#2A7340', 'O'), pages: ['Map of Lisbon', 'Directions to Sintra', 'Cycle map layer'] },
    { url: 'https://en.wikipedia.org/wiki/', title: 'Wikipedia', icon: glyph('#4A4339', 'W'), pages: ['Nimbostratus cloud', 'Cumulonimbus cloud', 'Typography', 'Lisbon tram network', 'Sourdough'] },
    { url: 'https://developer.mozilla.org/en-US/docs/', title: 'MDN Web Docs', icon: glyph('#2457C5', 'M'), pages: ['CSS grid layout', 'The dialog element', 'IntersectionObserver', 'ARIA: switch role', 'color-mix()'] },
    { url: 'https://news.ycombinator.com/', title: 'Hacker News', icon: glyph('#A84A0A', 'Y'), pages: ['Hacker News', 'Show HN: A calm browser', 'Ask HN: What are you reading?'] },
    { url: 'https://github.com/', title: 'GitHub', icon: '', pages: ['electron/electron: Build cross-platform desktop apps', 'Pull requests', 'Issues · nimbus-browser', 'Notifications'] },
    { url: 'https://www.bbc.co.uk/weather/', title: 'BBC Weather', icon: '', pages: ['Lisbon weather forecast', 'Weather for the week ahead', 'Rain radar'] },
    { url: 'https://www.theguardian.com/', title: 'The Guardian', icon: glyph('#1B4092', 'G'), pages: ['News, sport and opinion', 'Long reads', 'Recipes: autumn soups'] },
    { url: 'https://www.seat61.com/', title: 'The Man in Seat 61', icon: '', pages: ['Train travel in Portugal', 'Lisbon to Porto by train', 'Night trains in Europe'] },
    { url: 'https://stackoverflow.com/questions/', title: 'Stack Overflow', icon: glyph('#B4266B', 'S'), pages: ['How do I centre a div?', 'Debounce in vanilla JavaScript', 'Electron webview preload not running'] },
    { url: 'https://www.bookshop.org/', title: 'Bookshop', icon: '', pages: ['Your basket', 'The Cloudspotter’s Guide', 'Staff picks for November'] },
    { url: 'https://mail.proton.me/', title: 'Proton Mail', icon: glyph('#6A42C8', 'P'), pages: ['Inbox (3)', 'Drafts'] },
    { url: 'https://www.youtube.com/', title: 'YouTube', icon: '', pages: ['Time-lapse: storm clouds over the Atlantic', 'How bread is made', 'Lo-fi rain sounds'] },
    { url: 'http://localhost:3000/', title: 'localhost', icon: '', pages: ['Nimbus dev server', 'Component gallery'] },
    { url: 'https://www.metoffice.gov.uk/', title: 'Met Office', icon: '', pages: ['Cloud types explained', 'Shipping forecast'] }
  ];

  function slug(text) {
    return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  }

  var history = [];
  var historySeq = 0;
  if (!EMPTY) {
    var cursor = now - 6 * MINUTE;
    for (var i = 0; i < 268; i++) {
      var site = SITES[Math.floor(random() * SITES.length)];
      var pageIndex = Math.floor(random() * site.pages.length);
      var page = site.pages[pageIndex];
      var first = i < SITES.length * 2 && pageIndex === 0;
      historySeq += 1;
      history.push({
        id: 'h' + historySeq,
        url: first ? site.url : site.url + slug(page) + (i > 60 ? '?ref=' + i : ''),
        title: i % 37 === 11 ? '' : page + (first ? '' : ' – ' + site.title),
        favicon: site.icon,
        lastVisit: cursor,
        visitCount: 1 + Math.floor(random() * random() * 40)
      });
      // gaps: bursts of browsing with longer breaks, covering about three weeks
      cursor -= random() < 0.82 ? Math.floor(random() * 28 * MINUTE) + MINUTE : Math.floor(random() * 14 * HOUR) + 2 * HOUR;
    }
    // unique URLs only, as in the real store
    var seen = {};
    history = history.filter(function (entry) {
      if (seen[entry.url]) return false;
      seen[entry.url] = true;
      return true;
    });
  }
  var historyEvents = emitter();

  function matches(entry, query) {
    var tokens = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
    var haystack = (entry.title + ' ' + entry.url).toLowerCase();
    return tokens.every(function (token) { return haystack.indexOf(token) !== -1; });
  }

  /* ------------------------------------------------------------ bookmarks */
  var nodes = [
    { id: 'bar', type: 'folder', title: 'Bookmarks bar', parentId: null, index: 0, createdAt: now - 400 * DAY },
    { id: 'other', type: 'folder', title: 'Other bookmarks', parentId: null, index: 1, createdAt: now - 400 * DAY }
  ];
  var nodeSeq = 0;
  var bookmarkEvents = emitter();

  function childrenOf(parentId) {
    return nodes.filter(function (n) { return n.parentId === parentId; }).sort(function (a, b) { return a.index - b.index; });
  }

  function reindex(parentId) {
    childrenOf(parentId).forEach(function (n, index) { n.index = index; });
  }

  function findNode(id) {
    for (var k = 0; k < nodes.length; k++) if (nodes[k].id === id) return nodes[k];
    return null;
  }

  function addNode(type, fields, age) {
    nodeSeq += 1;
    var parentId = findNode(fields.parentId) ? fields.parentId : 'bar';
    var node = {
      id: 'b' + nodeSeq, type: type, title: String(fields.title || ''), parentId: parentId,
      index: childrenOf(parentId).length, createdAt: now - (age || 0)
    };
    if (type === 'bookmark') {
      node.url = String(fields.url || '');
      node.favicon = fields.favicon || '';
    }
    nodes.push(node);
    return node;
  }

  function isDescendant(id, ancestorId) {
    var node = findNode(id);
    while (node) {
      if (node.id === ancestorId) return true;
      node = findNode(node.parentId);
    }
    return false;
  }

  if (!EMPTY) {
    addNode('bookmark', { title: 'MDN Web Docs', url: 'https://developer.mozilla.org/', favicon: SITES[2].icon, parentId: 'bar' }, 90 * DAY);
    addNode('bookmark', { title: 'Wikipedia', url: 'https://en.wikipedia.org/', favicon: SITES[1].icon, parentId: 'bar' }, 80 * DAY);
    var recipes = addNode('folder', { title: 'Recipes', parentId: 'bar' }, 60 * DAY);
    addNode('bookmark', { title: 'Overnight sourdough', url: 'https://www.theguardian.com/food/overnight-sourdough', favicon: SITES[6].icon, parentId: recipes.id }, 30 * DAY);
    addNode('bookmark', { title: 'Caldo verde', url: 'https://www.bbcgoodfood.com/recipes/caldo-verde', parentId: recipes.id }, 12 * DAY);
    var baking = addNode('folder', { title: 'Baking', parentId: recipes.id }, 10 * DAY);
    addNode('bookmark', { title: 'Pastéis de nata, step by step', url: 'https://www.seriouseats.com/pasteis-de-nata', parentId: baking.id }, 9 * DAY);
    addNode('bookmark', { title: 'Autumn soups', url: 'https://www.theguardian.com/food/autumn-soups', favicon: SITES[6].icon, parentId: recipes.id }, 2 * DAY);
    addNode('bookmark', { title: 'Hacker News', url: 'https://news.ycombinator.com/', favicon: SITES[3].icon, parentId: 'bar' }, 50 * DAY);
    var travel = addNode('folder', { title: 'Travel', parentId: 'bar' }, 40 * DAY);
    addNode('bookmark', { title: 'Train travel in Portugal', url: 'https://www.seat61.com/Portugal.htm', parentId: travel.id }, 6 * DAY);
    addNode('bookmark', { title: 'OpenStreetMap', url: 'https://www.openstreetmap.org/', favicon: SITES[0].icon, parentId: travel.id }, 5 * DAY);
    addNode('bookmark', { title: 'A very long bookmark title that keeps going well past the width of any reasonable column to test truncation', url: 'https://example.org/a/very/long/path/that/keeps/going/and/going/for/a/while/index.html?with=query&and=more', parentId: 'bar' }, 3 * DAY);
    addNode('bookmark', { title: 'Electron documentation', url: 'https://www.electronjs.org/docs/latest/', parentId: 'other' }, DAY);
    addNode('folder', { title: 'Read later', parentId: 'other' }, 4 * HOUR);
    addNode('bookmark', { title: 'Cloud types explained', url: 'https://www.metoffice.gov.uk/weather/learn-about/weather/types-of-weather/clouds', parentId: 'other' }, 2 * HOUR);
  }

  /* ------------------------------------------------------------ downloads */
  var MB = 1024 * 1024;
  var downloads = EMPTY ? [] : [
    { id: 'd7', url: 'https://releases.ubuntu.com/24.04/ubuntu-24.04.1-desktop-amd64.iso', filename: 'ubuntu-24.04.1-desktop-amd64.iso', path: '/home/robin/Downloads/ubuntu-24.04.1-desktop-amd64.iso', state: 'progressing', received: 812 * MB, total: 5900 * MB, startedAt: now - 4 * MINUTE, speed: 3.4 * MB },
    { id: 'd6', url: 'https://stream.example.net/live/recording', filename: 'recording.webm', path: '/home/robin/Downloads/recording.webm', state: 'progressing', received: 12.4 * MB, total: 0, startedAt: now - 2 * MINUTE, speed: 0.4 * MB },
    { id: 'd5', url: 'https://cdn.example.org/media/lisbon-walk-4k.mp4', filename: 'lisbon-walk-4k.mp4', path: '/home/robin/Downloads/lisbon-walk-4k.mp4', state: 'paused', received: 220 * MB, total: 1400 * MB, startedAt: now - 26 * MINUTE, speed: 0 },
    { id: 'd4', url: 'https://www.metoffice.gov.uk/binaries/content/assets/cloud-atlas-2026-field-guide-final-print.pdf', filename: 'cloud-atlas-2026-field-guide-final-print.pdf', path: '/home/robin/Downloads/cloud-atlas-2026-field-guide-final-print.pdf', state: 'completed', received: 80 * MB, total: 80 * MB, startedAt: now - 3 * HOUR, speed: 0 },
    { id: 'd3', url: 'https://github.com/electron/electron/releases/download/v45.0.0/electron-v45.0.0-linux-x64.zip', filename: 'electron-v45.0.0-linux-x64.zip', path: '/home/robin/Downloads/electron-v45.0.0-linux-x64.zip', state: 'interrupted', received: 31 * MB, total: 112 * MB, startedAt: now - 26 * HOUR, speed: 0 },
    { id: 'd2', url: 'https://www.seat61.com/timetables/lisbon-porto.pdf', filename: 'lisbon-porto.pdf', path: '/home/robin/Downloads/lisbon-porto.pdf', state: 'cancelled', received: 0.2 * MB, total: 1.8 * MB, startedAt: now - 2 * DAY, speed: 0 },
    { id: 'd1', url: 'https://upload.wikimedia.org/wikipedia/commons/nimbostratus.jpg', filename: 'nimbostratus.jpg', path: '/home/robin/Downloads/nimbostratus.jpg', state: 'completed', received: 3.2 * MB, total: 3.2 * MB, startedAt: now - 5 * DAY, speed: 0 }
  ];
  var downloadEvents = emitter();

  function findDownload(id) {
    for (var k = 0; k < downloads.length; k++) if (downloads[k].id === id) return downloads[k];
    return null;
  }

  function emitDownloads(reason, id) {
    downloadEvents.emit({ reason: reason, id: id || null, list: downloads });
  }

  setInterval(function () {
    downloads.forEach(function (item) {
      if (item.state !== 'progressing') return;
      item.speed = Math.max(0.2 * MB, item.speed * (0.9 + random() * 0.2));
      item.received += item.speed / 2;
      if (item.total && item.received >= item.total) {
        item.received = item.total;
        item.state = 'completed';
        item.speed = 0;
        emitDownloads('done', item.id);
      } else {
        emitDownloads('progress', item.id);
      }
    });
  }, 500);

  /* ------------------------------------------------------------ shortcuts */
  var shortcuts = [];

  /* ------------------------------------------------------------- profiles */
  var PICKER = params.get('mock-picker') === '1';
  var profiles = [
    { id: 'default', name: 'Personal', accent: 'rain', glyph: 'initial', createdAt: now - 30 * DAY, windows: 1 },
    { id: 'p3f9a1c2e', name: 'Work', accent: 'sky', glyph: 'briefcase', createdAt: now - 3 * DAY, windows: 2 }
  ];
  if (params.get('mock-profiles') === '1') profiles.length = 1;
  profiles[0].accent = settings.accent;
  var currentProfileId = PICKER ? null : 'default';
  var askAtStartup = false;
  var profileEvents = emitter();
  var cloneEvents = emitter();
  var profileSeq = 0;
  var cloneJob = null;
  var cloneTimer = 0;
  var mockJobPhase = params.get('mock-job');
  if (mockJobPhase && mockJobPhase !== 'failed') {
    cloneJob = {
      jobId: 'mockjob', sourceId: 'default', sourceName: 'Personal', name: 'Personal copy',
      phase: mockJobPhase, copiedBytes: mockJobPhase === 'copying' ? 432013312 : 0,
      totalBytes: mockJobPhase === 'copying' || mockJobPhase === 'finishing' ? 1342177280 : 0
    };
    if (mockJobPhase === 'finishing') cloneJob.copiedBytes = cloneJob.totalBytes;
  }

  function profileInfo(profile) {
    return {
      id: profile.id, name: profile.name, accent: profile.accent, glyph: profile.glyph, createdAt: profile.createdAt,
      windows: profile.windows, normalWindows: profile.windows, isCurrent: profile.id === currentProfileId
    };
  }
  function profileList() {
    return {
      profiles: profiles.map(profileInfo),
      currentId: currentProfileId,
      lastUsedId: profiles[0].id,
      askAtStartup: askAtStartup && profiles.length >= 2,
      job: cloneJob
    };
  }
  function profilesChanged() {
    profileEvents.emit(profileList());
  }
  function findProfile(id) {
    return profiles.filter(function (profile) { return profile.id === id; })[0] || null;
  }
  function checkProfileInput(input, required, exceptId) {
    var out = {};
    var source = input && typeof input === 'object' ? input : {};
    if (required || 'name' in source) {
      var name = typeof source.name === 'string' ? source.name.trim() : '';
      if (!name) return { ok: false, error: 'name-empty' };
      if (name.length > 32) return { ok: false, error: 'invalid' };
      var key = name.toLocaleLowerCase();
      if (profiles.some(function (p) { return p.id !== exceptId && p.name.toLocaleLowerCase() === key; })) return { ok: false, error: 'name-taken' };
      out.name = name;
    }
    if (required || 'accent' in source) {
      if (VALID.accent.indexOf(source.accent) === -1) return { ok: false, error: 'invalid' };
      out.accent = source.accent;
    }
    if (required || 'glyph' in source) {
      if (typeof source.glyph !== 'string' || !source.glyph) return { ok: false, error: 'invalid' };
      out.glyph = source.glyph;
    }
    return { ok: true, values: out };
  }
  function newMockProfile(values) {
    profileSeq += 1;
    var profile = { id: 'p0000000' + profileSeq, name: values.name, accent: values.accent, glyph: values.glyph, createdAt: Date.now(), windows: 0 };
    profiles.push(profile);
    return profile;
  }
  function runMockClone() {
    var phases = ['closing', 'preparing', 'copying', 'copying', 'copying', 'finishing'];
    var step = 0;
    cloneTimer = setInterval(function () {
      if (!cloneJob) return;
      if (step < phases.length) {
        cloneJob.phase = phases[step];
        cloneJob.totalBytes = step >= 2 ? 1342177280 : 0;
        cloneJob.copiedBytes = step >= 2 ? Math.min(cloneJob.totalBytes, (step - 1) * 432013312) : 0;
        step += 1;
        cloneEvents.emit(cloneJob);
        return;
      }
      clearInterval(cloneTimer);
      var done = cloneJob;
      cloneJob = null;
      var created = newMockProfile({ name: done.name, accent: done.accent, glyph: done.glyph });
      done.phase = 'done';
      done.profile = profileInfo(created);
      cloneEvents.emit(done);
      profilesChanged();
    }, 600);
  }
  var profilesApi = {
    list: function () { return later(profileList()); },
    create: function (input) {
      var checked = checkProfileInput(input, true, null);
      if (!checked.ok) return later(checked);
      if (profiles.length >= 24) return later({ ok: false, error: 'limit' });
      var profile = newMockProfile(checked.values);
      profile.windows = 1;
      profilesChanged();
      return later({ ok: true, profile: profileInfo(profile) });
    },
    update: function (id, patch) {
      var profile = findProfile(id);
      if (!profile) return later({ ok: false, error: 'not-found' });
      var checked = checkProfileInput(patch, false, id);
      if (!checked.ok) return later(checked);
      Object.keys(checked.values).forEach(function (key) { profile[key] = checked.values[key]; });
      profilesChanged();
      return later({ ok: true, profile: profileInfo(profile) });
    },
    remove: function (id) {
      var profile = findProfile(id);
      if (!profile) return later({ ok: false, error: 'not-found' });
      if (profiles.length <= 1) return later({ ok: false, error: 'last' });
      if (cloneJob && cloneJob.sourceId === id) return later({ ok: false, error: 'busy' });
      profiles.splice(profiles.indexOf(profile), 1);
      profilesChanged();
      return later({ ok: true });
    },
    open: function (id) {
      var profile = findProfile(id);
      if (!profile) return later({ ok: false, error: 'not-found' });
      if (cloneJob && cloneJob.sourceId === id) return later({ ok: false, error: 'busy' });
      profile.windows += 1;
      profilesChanged();
      return later({ ok: true });
    },
    setAskAtStartup: function (on) {
      askAtStartup = on === true;
      profilesChanged();
      return later({ ok: true, askAtStartup: askAtStartup });
    },
    clone: function (id, options) {
      var source = findProfile(id);
      if (!source) return later({ ok: false, error: 'not-found' });
      var opts = options && typeof options === 'object' ? options : {};
      var checked = checkProfileInput({ name: opts.name, accent: opts.accent, glyph: source.glyph }, true, null);
      if (!checked.ok) return later(checked);
      if (cloneJob) return later({ ok: false, error: 'busy' });
      if (profiles.length >= 24) return later({ ok: false, error: 'limit' });
      if (source.windows > 0 && opts.closeWindows !== true) return later({ ok: false, error: 'has-windows', windows: source.windows });
      source.windows = 0;
      cloneJob = {
        jobId: 'mockjob' + Date.now(), sourceId: source.id, sourceName: source.name, name: checked.values.name,
        accent: checked.values.accent, glyph: source.glyph, phase: 'closing', copiedBytes: 0, totalBytes: 0
      };
      cloneEvents.emit(cloneJob);
      profilesChanged();
      runMockClone();
      return later({ ok: true, jobId: cloneJob.jobId });
    },
    cancelClone: function (jobId) {
      if (!cloneJob || cloneJob.jobId !== jobId) return later({ ok: false, error: 'not-found' });
      if (cloneJob.phase === 'finishing') return later({ ok: false, error: 'too-late' });
      clearInterval(cloneTimer);
      var cancelled = cloneJob;
      cloneJob = null;
      cancelled.phase = 'cancelled';
      cloneEvents.emit(cancelled);
      profilesChanged();
      return later({ ok: true });
    },
    onChange: profileEvents.on,
    onCloneProgress: cloneEvents.on
  };
  if (mockJobPhase === 'failed') {
    setTimeout(function () {
      cloneEvents.emit({
        jobId: 'mockjob', sourceId: 'default', sourceName: 'Personal', name: 'Personal copy',
        phase: 'failed', copiedBytes: 0, totalBytes: 0, error: 'no-space'
      });
    }, 150);
  }

  /* ------------------------------------------------------------ passwords */
  // ?mock-protection=weak|none shows the weak-storage note.
  var protection = ['weak', 'none'].indexOf(params.get('mock-protection')) !== -1 ? params.get('mock-protection') : 'os';
  var weakOptIn = false;
  var passwordEvents = emitter();
  var logins = EMPTY ? [] : [
    { id: 'a1b2c3d4e5f60718', origin: 'https://accounts.example.com', username: 'robin@example.com', password: 'cumulus-Harbour-41', createdAt: now - 40 * DAY, updatedAt: now - 9 * DAY, lastUsedAt: now - 2 * HOUR },
    { id: 'b2c3d4e5f6071829', origin: 'https://www.seat61.com', username: 'robin', password: 'Lisbon*Porto*2026', createdAt: now - 12 * DAY, updatedAt: now - 12 * DAY, lastUsedAt: now - 3 * DAY },
    { id: 'c3d4e5f607182930', origin: 'http://192.168.1.1', username: 'admin', password: 'router-admin', createdAt: now - 200 * DAY, updatedAt: now - 200 * DAY, lastUsedAt: 0 }
  ];
  var neverSave = EMPTY ? [] : ['https://bank.example'];
  var removedLogins = {};

  function publicLogin(login) {
    return { id: login.id, origin: login.origin, username: login.username, createdAt: login.createdAt, updatedAt: login.updatedAt, lastUsedAt: login.lastUsedAt, unreadable: false };
  }
  function findLogin(id) {
    return logins.filter(function (login) { return login.id === id; })[0] || null;
  }
  function mockOrigin(site) {
    try {
      var parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(String(site)) ? String(site) : 'https://' + site);
      return /^https?:$/.test(parsed.protocol) ? parsed.origin : null;
    } catch (err) {
      return null;
    }
  }
  function passwordStatus() {
    return { protection: protection, backend: protection === 'os' ? 'gnome_libsecret' : protection === 'weak' ? 'basic_text' : 'unavailable',
      canStore: protection === 'os' || weakOptIn, optedIn: weakOptIn, count: logins.length, isPrivate: PRIVATE };
  }
  var passwordsApi = {
    status: function () { return later(passwordStatus()); },
    list: function () { return later({ logins: logins.map(publicLogin), never: neverSave }); },
    reveal: function (id) { var login = findLogin(id); return later(login ? login.password : null); },
    copy: function (id) { return later(!!findLogin(id)); },
    copyText: function (text) { return later(typeof text === 'string' && text.length > 0); },
    add: function (input) {
      var origin = mockOrigin(input && input.site);
      if (!origin) return later({ ok: false, error: 'invalid-site' });
      if (!input.password) return later({ ok: false, error: 'invalid' });
      if (logins.some(function (login) { return login.origin === origin && login.username === input.username; })) return later({ ok: false, error: 'exists' });
      var login = { id: 'm' + Date.now().toString(16), origin: origin, username: String(input.username || ''), password: input.password, createdAt: Date.now(), updatedAt: Date.now(), lastUsedAt: 0 };
      logins.push(login);
      passwordEvents.emit();
      return later({ ok: true, login: publicLogin(login) });
    },
    update: function (id, patch) {
      var login = findLogin(id);
      if (!login) return later({ ok: false, error: 'not-found' });
      var origin = patch && patch.site !== undefined ? mockOrigin(patch.site) : login.origin;
      if (!origin) return later({ ok: false, error: 'invalid-site' });
      login.origin = origin;
      if (patch && typeof patch.username === 'string') login.username = patch.username;
      if (patch && patch.password) login.password = patch.password;
      login.updatedAt = Date.now();
      passwordEvents.emit();
      return later({ ok: true, login: publicLogin(login) });
    },
    remove: function (id) {
      var login = findLogin(id);
      if (!login) return later({ ok: false, error: 'not-found' });
      logins.splice(logins.indexOf(login), 1);
      removedLogins['undo-' + id] = login;
      passwordEvents.emit();
      return later({ ok: true, undoToken: 'undo-' + id });
    },
    restore: function (token) {
      var login = removedLogins[token];
      if (!login) return later({ ok: false, error: 'expired' });
      delete removedLogins[token];
      logins.push(login);
      passwordEvents.emit();
      return later({ ok: true });
    },
    removeNever: function (origin) {
      neverSave = neverSave.filter(function (item) { return item !== origin; });
      passwordEvents.emit();
      return later({ ok: true });
    },
    optIn: function () {
      weakOptIn = true;
      settings.allowWeakPasswordStorage = true;
      settingsEvents.emit(settings);
      return later({ ok: true });
    },
    importCsv: function () { return later({ ok: true, imported: 42, duplicates: 3, invalid: 1 }); },
    exportCsv: function () { return later({ ok: true, exported: logins.length, skipped: 0, path: '/home/robin/Downloads/Nimbus passwords.csv' }); },
    showExported: function () { return later(true); },
    onChange: function (callback) { return passwordEvents.on(callback); },
    onHide: function () { return function () {}; }
  };

  /* ----------------------------------------------------------- extensions */
  var extensionEvents = emitter();
  var extensionItems = EMPTY ? [] : [
    {
      id: 'dbmfcoekclfaeppnhbhemjdckkhghdli', name: 'Reading ruler', version: '2.4.1',
      description: 'Dims everything but the line you are reading. Works on articles and long documents.',
      manifestVersion: 3, source: 'crx', location: '', enabled: true, pinned: true, status: 'loaded', error: null,
      warnings: [], access: ['Read and change everything on all websites you visit, including what you type'],
      icon: glyph('#2F6FD0', 'R'), hasPopup: true, hasOptions: true
    },
    {
      id: 'cjpalhdlnbpafiamejdnhcphjbkeiagm', name: 'Tab tidy (dev)', version: '0.1.0',
      description: 'Groups tabs by site.',
      manifestVersion: 3, source: 'folder', location: '/home/robin/dev/tab-tidy', enabled: true, pinned: false, status: 'loaded', error: null,
      warnings: ['It uses “tabGroups”, which Nimbus doesn’t support.', 'Its keyboard shortcuts aren’t available.'],
      access: ['See the addresses and titles of your open tabs'], icon: null, hasPopup: false, hasOptions: false
    }
  ];
  var mockSummary = {
    name: 'Night reader', version: '1.2.0', description: 'A calm dark theme for any page.', icon: glyph('#7A4FC4', 'N'),
    access: ['Read and change everything on example.com and example.org, including what you type'],
    warnings: ['It uses “notifications”, which Nimbus doesn’t support.'], source: 'zip', replaces: null
  };
  function findExtension(id) {
    return extensionItems.filter(function (item) { return item.id === id; })[0] || null;
  }
  var extensionsApi = {
    list: function () { return later(extensionItems); },
    pick: function (kind) {
      if (kind !== 'folder' && kind !== 'file') return later({ ok: false, error: 'bad-kind' });
      var summary = clone(mockSummary);
      summary.source = kind === 'folder' ? 'folder' : 'zip';
      return later({ ok: true, token: 'mock-token', summary: summary });
    },
    install: function () {
      var item = {
        id: 'aaaabbbbccccddddeeeeffffgggghhhh', name: mockSummary.name, version: mockSummary.version, description: mockSummary.description,
        manifestVersion: 3, source: 'zip', location: '', enabled: true, pinned: false, status: 'loaded', error: null,
        warnings: mockSummary.warnings.slice(), access: mockSummary.access.slice(), icon: mockSummary.icon, hasPopup: true, hasOptions: false
      };
      if (!findExtension(item.id)) extensionItems.push(item);
      extensionEvents.emit(extensionItems);
      return later({ ok: true, extension: item, updated: false });
    },
    cancel: function () { return later({ ok: true }); },
    setEnabled: function (id, on) {
      var item = findExtension(id);
      if (!item) return later({ ok: false, error: 'not-found' });
      item.enabled = !!on;
      item.status = on ? 'loaded' : 'disabled';
      extensionEvents.emit(extensionItems);
      return later({ ok: true, extension: item });
    },
    setPinned: function (id, pinned) {
      var item = findExtension(id);
      if (!item) return later({ ok: false, error: 'not-found' });
      if (pinned && !item.hasPopup) return later({ ok: false, error: 'no-popup' });
      item.pinned = !!pinned;
      extensionEvents.emit(extensionItems);
      return later({ ok: true });
    },
    reload: function (id) {
      var item = findExtension(id);
      if (!item) return later({ ok: false, error: 'not-found' });
      return later(item.enabled ? { ok: true, extension: item } : { ok: false, error: 'disabled' });
    },
    remove: function (id) {
      var item = findExtension(id);
      if (!item) return later({ ok: false, error: 'not-found' });
      extensionItems.splice(extensionItems.indexOf(item), 1);
      extensionEvents.emit(extensionItems);
      return later({ ok: true });
    },
    openOptions: function (id) { return later(findExtension(id) ? { ok: true } : { ok: false, error: 'not-found' }); },
    showFolder: function () { return later(true); },
    onChange: function (callback) { return extensionEvents.on(callback); }
  };

  /* ------------------------------------------------------------------ api */
  window.NimbusMockPage = {
    bootstrap: {
      settings: clone(settings),
      isPrivate: PRIVATE,
      platform: 'linux',
      profile: PICKER ? null : { id: 'default', name: 'Personal', accent: settings.accent, glyph: 'initial' },
      picker: PICKER,
      passwordStorage: { protection: protection, canStore: protection === 'os' }
    },
    isPrivate: PRIVATE,
    profiles: profilesApi,
    passwords: passwordsApi,
    extensions: extensionsApi,
    passwordStatus: function () { return later(passwordStatus()); },

    settings: {
      get: function () { return later(settings); },
      set: function (patch) {
        Object.keys(patch || {}).forEach(function (key) {
          if (!Object.prototype.hasOwnProperty.call(settings, key)) return;
          if (VALID[key] && VALID[key].indexOf(patch[key]) === -1) return;
          if (typeof settings[key] !== typeof patch[key]) return;
          settings[key] = patch[key];
        });
        settingsEvents.emit(settings);
        return later(settings);
      },
      onChange: settingsEvents.on
    },

    bookmarks: {
      list: function () { return later(nodes); },
      add: function (fields) {
        var node = addNode('bookmark', fields || {});
        bookmarkEvents.emit();
        return later(node);
      },
      addFolder: function (fields) {
        var node = addNode('folder', fields || {});
        bookmarkEvents.emit();
        return later(node);
      },
      update: function (id, patch) {
        var node = findNode(id);
        if (!node || node.parentId === null) return later(null);
        ['title', 'url', 'favicon'].forEach(function (key) {
          if (patch && typeof patch[key] === 'string') node[key] = patch[key];
        });
        bookmarkEvents.emit();
        return later(node);
      },
      remove: function (id) {
        var node = findNode(id);
        if (!node || node.parentId === null) return later(false);
        var parentId = node.parentId;
        nodes = nodes.filter(function (n) { return !isDescendant(n.id, id); });
        reindex(parentId);
        bookmarkEvents.emit();
        return later(true);
      },
      move: function (id, target) {
        var node = findNode(id);
        var parent = target && findNode(target.parentId);
        if (!node || node.parentId === null || !parent || parent.type !== 'folder' || isDescendant(parent.id, id)) return later(null);
        var oldParent = node.parentId;
        node.parentId = null;
        reindex(oldParent);
        var siblings = childrenOf(parent.id);
        var index = Math.max(0, Math.min(Number(target.index) >= 0 ? Number(target.index) : siblings.length, siblings.length));
        siblings.splice(index, 0, node);
        node.parentId = parent.id;
        siblings.forEach(function (n, position) { n.index = position; });
        bookmarkEvents.emit();
        return later(node);
      },
      findByUrl: function (url) {
        var found = nodes.filter(function (n) { return n.type === 'bookmark' && n.url === url; })[0];
        return later(found || null);
      },
      onChange: bookmarkEvents.on
    },

    history: {
      search: function (options) {
        var o = options || {};
        var list = history.filter(function (entry) {
          if (o.from !== undefined && o.from !== null && entry.lastVisit < o.from) return false;
          if (o.to !== undefined && o.to !== null && entry.lastVisit >= o.to) return false;
          return matches(entry, o.query);
        });
        var offset = Number(o.offset) || 0;
        var limit = Number(o.limit) || 100;
        return later(list.slice(offset, offset + limit));
      },
      remove: function (id) {
        var before = history.length;
        history = history.filter(function (entry) { return entry.id !== id; });
        historyEvents.emit();
        return later(history.length !== before);
      },
      clear: function (options) {
        var since = (options && Number(options.since)) || 0;
        var until = options && options.until ? Number(options.until) : Infinity;
        var before = history.length;
        history = history.filter(function (entry) { return entry.lastVisit < since || entry.lastVisit >= until; });
        historyEvents.emit();
        return later(before - history.length);
      },
      suggest: function (query, limit) {
        return later(history.filter(function (entry) { return matches(entry, query); }).slice(0, limit || 8));
      },
      topSites: function (limit) {
        var byHost = {};
        history.forEach(function (entry) {
          var host;
          try {
            host = new URL(entry.url).host;
          } catch (err) {
            return;
          }
          if (!byHost[host] || byHost[host].visitCount < entry.visitCount) byHost[host] = entry;
        });
        var list = Object.keys(byHost).map(function (host) { return byHost[host]; })
          .sort(function (a, b) { return b.visitCount - a.visitCount; });
        return later(list.slice(0, limit || 8));
      },
      onChange: historyEvents.on
    },

    downloads: {
      list: function () { return later(downloads); },
      pause: function (id) {
        var item = findDownload(id);
        if (!item || item.state !== 'progressing') return later(false);
        item.state = 'paused';
        item.speed = 0;
        emitDownloads('progress', id);
        return later(true);
      },
      resume: function (id) {
        var item = findDownload(id);
        if (!item || item.state !== 'paused') return later(false);
        item.state = 'progressing';
        item.speed = 2 * MB;
        emitDownloads('progress', id);
        return later(true);
      },
      cancel: function (id) {
        var item = findDownload(id);
        if (!item || (item.state !== 'progressing' && item.state !== 'paused')) return later(false);
        item.state = 'cancelled';
        item.speed = 0;
        emitDownloads('done', id);
        return later(true);
      },
      open: function (id) {
        var item = findDownload(id);
        return later(!!item && item.id !== 'd1');
      },
      showInFolder: function (id) {
        var item = findDownload(id);
        return later(!!item && item.id !== 'd1');
      },
      remove: function (id) {
        var before = downloads.length;
        downloads = downloads.filter(function (item) { return item.id !== id; });
        emitDownloads('removed', id);
        return later(downloads.length !== before);
      },
      clearFinished: function () {
        var before = downloads.length;
        downloads = downloads.filter(function (item) { return item.state === 'progressing' || item.state === 'paused'; });
        emitDownloads('cleared', null);
        return later(before - downloads.length);
      },
      onUpdate: downloadEvents.on
    },

    data: {
      clear: function (options) {
        var o = options || {};
        if (o.history) {
          history = history.filter(function (entry) { return entry.lastVisit < (o.since || 0); });
          historyEvents.emit();
        }
        if (o.downloads) {
          downloads = downloads.filter(function (item) {
            return item.state === 'progressing' || item.state === 'paused' || item.startedAt < (o.since || 0);
          });
          emitDownloads('cleared', null);
        }
        return new Promise(function (resolve) {
          setTimeout(function () { resolve({ ok: true }); }, 500);
        });
      }
    },

    suggest: {
      search: function () { return later([]); }
    },

    // Inside Nimbus main fetches site icons and answers with data: URLs. There is
    // no main process here and the page must not load them itself: none is found
    // (the mock data carries its icons as data: URLs, which need no lookup).
    favicons: {
      resolveAll: function (list) {
        return later((Array.isArray(list) ? list : []).map(function () { return ''; }));
      }
    },

    shortcuts: {
      list: function () { return later(shortcuts); },
      save: function (list) {
        shortcuts = Array.isArray(list) ? clone(list) : [];
        return later(undefined);
      }
    },

    openUrl: function (url, options) {
      if (options && options.newTab) window.open(url, '_blank', 'noopener');
      else window.location.href = url;
      return later(undefined);
    },
    chooseDownloadFolder: function () {
      return later('/home/robin/Documents/Saved from the web/2026/November');
    },
    appInfo: function () {
      return later({ name: 'Nimbus', version: '1.0.0', electron: '45.0.0', chrome: '148.0.7778.56' });
    },
    updates: (function () {
      var status = {
        state: 'idle', enabled: true, currentVersion: '1.0.0', bundledVersion: '1.0.0', updated: false, version: '',
        progress: null, error: null, auto: true, lastCheck: 0, releaseUrl: 'https://example.com/releases', rolledBack: null
      };
      return {
        status: function () { return later(clone(status)); },
        check: function () {
          status.state = 'up-to-date';
          status.lastCheck = Date.now();
          return later(clone(status));
        },
        setAuto: function (on) {
          status.auto = on === true;
          return later(clone(status));
        },
        restart: function () { return later(false); },
        onChange: function () { return function () {}; }
      };
    })()
  };
})();
