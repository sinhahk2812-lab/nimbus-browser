/* Boot: settings and theme sync (6.10), module start-up, session restore. */
(function () {
  'use strict';
  var NB = window.NB;
  var U = NB.util;
  var T = NB.tabs;
  var root = document.documentElement;

  U.hydrateIcons(document);

  /* Window-controls overlay: detect whether env(titlebar-area-*) is provided (4.3). */
  (function detectOverlay() {
    var probe = U.el('div', { style: 'position:absolute;visibility:hidden;width:env(titlebar-area-width, 7777px);height:0' });
    document.body.appendChild(probe);
    root.setAttribute('data-wco', probe.getBoundingClientRect().width === 7777 ? 'false' : 'true');
    probe.remove();
  })();

  if (NB.isPrivate) U.$('private-badge').hidden = false;

  /* ---------- theme ---------- */
  var lastTitleBar = '';
  function syncTitleBar() {
    var style = getComputedStyle(root);
    var theme = {
      color: style.getPropertyValue('--titlebar-color').trim(),
      symbolColor: style.getPropertyValue('--titlebar-symbol').trim(),
      height: parseInt(style.getPropertyValue('--tabstrip-h'), 10) || 40
    };
    var key = JSON.stringify(theme);
    if (key === lastTitleBar || !theme.color) return;
    lastTitleBar = key;
    U.safe(NB.api.win.setTitleBarTheme(theme));
  }
  function applySettings(settings) {
    if (!settings || typeof settings !== 'object') return;
    NB.settings = settings;
    NB.applyThemeAttributes(settings);
    NB.bus.emit('settings', settings);
    NB.toolbar.updateChip();
    syncTitleBar();
    /* density changes move every anchor */
    requestAnimationFrame(function () {
      NB.pop.reposition();
    });
  }
  var scheme = window.matchMedia('(prefers-color-scheme: dark)');
  if (scheme.addEventListener) scheme.addEventListener('change', syncTitleBar);
  else if (scheme.addListener) scheme.addListener(syncTitleBar);

  /* ---------- window title ---------- */
  function syncTitle() {
    var tab = T.active();
    var title = tab ? T.titleOf(tab) : '';
    /* With several profiles the window says whose it is (task switcher, screen readers). */
    var suffix = NB.profileCount >= 2 ? NB.profile.name + (NB.isPrivate ? ' (Private)' : '') + ' – Nimbus' : 'Nimbus';
    document.title = title ? title + ' – ' + suffix : suffix;
  }
  NB.bus.on('profile', syncTitle);
  NB.bus.on('tab-activated', syncTitle);
  NB.bus.on('tab-updated', function (tab) {
    if (tab.id === T.activeId) syncTitle();
  });

  /* ---------- never let a dropped link or file replace the browser UI ---------- */
  document.addEventListener('dragover', function (ev) {
    ev.preventDefault();
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = ev.target.closest && ev.target.closest('#chrome') ? 'copy' : 'none';
  });
  document.addEventListener('drop', function (ev) {
    ev.preventDefault();
    if (!ev.dataTransfer || !(ev.target.closest && ev.target.closest('#chrome'))) return;
    var text = ev.dataTransfer.getData('text/uri-list') || ev.dataTransfer.getData('text/plain') || '';
    var first = text.split(/\r?\n/).filter(function (line) { return line && line.charAt(0) !== '#'; })[0];
    var resolved = first ? U.resolveInput(first) : null;
    if (resolved && resolved.kind === 'url' && /^(https?|file):/i.test(resolved.url)) {
      T.create({ url: resolved.url, activate: true, focus: 'page' });
    }
  });

  /* ---------- start ---------- */
  function start(settings) {
    if (settings) NB.settings = settings;
    NB.toolbar.init();
    applySettings(NB.settings);
    NB.commands.init();
    NB.permissions.init();
    NB.passwords.init();
    NB.bookmarks.init();
    NB.downloads.init();
    NB.extensions.init();
    NB.profiles.init();
    NB.api.settings.onChange(applySettings);

    /* Electron makes <webview> a real element only once the document has been parsed, and the
       saved session can arrive before that. A tab created earlier holds a plain element with no
       loadURL(), so a navigation asked for in that moment would be dropped. */
    var parsed = new Promise(function (resolve) {
      if (document.readyState !== 'loading') resolve();
      else document.addEventListener('DOMContentLoaded', resolve, { once: true });
    });
    Promise.all([U.safe(NB.api.session.load()), parsed]).then(function (loaded) {
      var state = loaded[0];
      T.restore(state || { tabs: [{ url: U.NEWTAB }], activeIndex: 0 });
      NB.toolbar.update();
      NB.omnibox.sync();
      NB.bookmarks.updateStar();
      syncTitle();
    });
  }

  if (NB.settings && Object.keys(NB.settings).length) {
    start(null);
  } else {
    U.safe(NB.api.settings.get()).then(function (settings) {
      start(settings || {});
    });
  }
})();
